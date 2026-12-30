import { createHash, randomUUID } from "node:crypto";
import type { Connection } from "./connection.js";
import type { Db } from "./sql.js";
import { connectD1Database, inD1Transaction, isD1Database } from "./d1.js";
import type { D1Connection, D1Database } from "./d1.js";
import { z } from "zod";
import { checkResultSchema, hasCredential, maxConsecutiveBlocks, redactCredentials } from "../check.js";
import type { CheckInput, CheckResult } from "../check.js";
import { boundedCaptureLimitation, conversationAnswer, greetingReply } from "../conversation.js";
import { bound, displayName, maxToolResultBytes, textMarker, toolResultMarker } from "../limits.js";
import { citeSources, splitAnswer } from "../telegram/markdown.js";
import {
  AuthorityDenied, commandSchema, effectSchema, eventSchema, grantSchema, memorySchema,
  routineSchema, scopeSchema, sourceSchema, taskSchema, taskViewSchema, transcriptSchema,
  turnSchema, toolCallSchema, workspaceViewSchema, githubReadTools, isInternalCall, isInternalTool,
} from "../core.js";
import type {
  AuditEvent, AuthorityVerifier, Command, CommandInput, ConnectorReceipt, Delivery, Effect, Grant,
  InternalCall, Job, JobQueue, Lease, Memory, ModelCallError, ModelInput, NormalizedUpdate, Receipt, Routine, Scope, Seed, Source, Store,
  StoreOptions, Task, TaskView, ToolCall, ToolName, Transcript, Turn, WorkspaceView,
} from "../core.js";
import { nextRoutineRun, preview, requestedTiming, routineConfirmation, runTime, scheduleWords } from "../schedule.js";


type Table = "scopes" | "tasks" | "sources" | "effects" | "approvals" | "events" | "memories" | "routines" | "grants";
type AuthorityChecks = { botValid: boolean; requesterValid: boolean; unverified: boolean };
type LeasedJob = { db: Db; scope: Scope; row: z.infer<typeof jobRowSchema>; lease: Lease; checks: AuthorityChecks };
// Set when a person asked through a task's internal tool. `recordId` keys the new record to
// its effect, and `taskId` is the task that must survive its own correction.
type ChatOrigin = { recordId: string; taskId: string };
type CommandContext = { db: Db; scope: Scope; userId: string; role: string; denied: (message?: string) => Receipt; chat: ChatOrigin | undefined };
type ToolOutcome = { ok: boolean; content: string };
const succeeded = (content: object): ToolOutcome => ({ ok: true, content: JSON.stringify(content) });
const refused = (content: string): ToolOutcome => ({ ok: false, content });
const inactiveScopeCommands = new Set<Command["kind"]>(["set_scope", "stop", "cancel", "forget_sources", "correct_memory", "set_memory"]);

type RoutineOccurrenceWalk =
  | { truncated: false; occurrence: number; nextAt: number }
  | { truncated: true; nextAt: number };

// Scheduled occurrence at or before now, walked in wall-clock steps. When the walk
// exceeds 50 intervals, the backlog is truncated and the routine advances directly
// to the next future run without replaying stale occurrences.
function walkWallClockOccurrence(routine: Routine, now: number): RoutineOccurrenceWalk {
  let occurrence = routine.nextAt;
  let next = nextRoutineRun(routine, occurrence);
  let walked = 0;
  while (next <= now && walked < 50) {
    occurrence = next;
    next = nextRoutineRun(routine, occurrence);
    walked += 1;
  }
  if (next <= now) {
    if (routine.calendar) return { truncated: true, nextAt: nextRoutineRun(routine, now) };
    let fast = occurrence;
    const jumps = Math.max(1, Math.floor((now - fast) / routine.intervalMs) - 1);
    fast += jumps * routine.intervalMs;
    while (fast <= now) {
      fast = nextRoutineRun(routine, fast);
    }
    return { truncated: true, nextAt: fast };
  }
  return { truncated: false, occurrence, nextAt: next };
}
function grantForCall(grants: Grant[], call: ToolCall): Grant | undefined {
  if (isInternalCall(call)) return undefined;
  if (call.name === "notion_search" || call.name === "notion_read_page") return grants.find(grant => grant.active && grant.kind === "notion_scope" && grant.read);
  return grants.find(grant => grant.active && grant.kind !== "notion_scope" && grant.repository === call.input.repository && (githubReadTools.includes(call.name) ? grant.read : grant.write));
}
type Location = z.infer<typeof locationSchema>;
const locationSchema = z.object({ workspace_id: z.string(), scope_id: z.string() });
const receiptSchema = z.object({ kind: z.enum(["accepted", "duplicate", "ignored", "denied"]), taskId: z.string().optional(), message: z.string().optional() });
const deliverySchema = z.object({ id: z.string(), taskId: z.string().nullable(), scopeId: z.string(), chatId: z.string(), topicId: z.number().int().nullable(), text: z.string(), buttons: z.array(z.object({ text: z.string(), data: z.string() })), messageId: z.number().int().nullable(), replyTo: z.number().int().optional(), format: z.literal("markdown").optional(), rest: z.array(z.string()).optional(), purpose: z.enum(["acknowledgement", "progress", "settings"]).optional() });
const jobRowSchema = z.object({ workspace_id: z.string(), scope_id: z.string(), task_id: z.string().nullable(), id: z.string(), entity_id: z.string(), kind: z.enum(["model", "effect", "delivery"]), data: z.unknown(), state: z.enum(["ready", "leased", "done", "held"]), token: z.string().nullable(), worker_id: z.string().nullable(), expires_at: z.coerce.number().nullable(), attempts: z.number() });
const workspaceRowSchema = z.object({ budget: z.coerce.number(), held: z.coerce.number(), spent: z.coerce.number(), authority_revision: z.number() });
const totalsSchema = z.object({ held: z.coerce.number(), spent: z.coerce.number() });
const dependencySchema = z.object({ id: z.string(), revision: z.number().int().positive() });
// Rows left by the removed manager approval flow.
const legacyApprovalSchema = z.object({ id: z.string(), effectId: z.string(), state: z.string() }).passthrough();
const steeringSchema = z.object({ text: z.string(), answering: z.string().optional() });
const reservationSchema = z.object({ token: z.string(), amount: z.coerce.number(), charged: z.coerce.number(), expired: z.boolean(), epoch: z.number(), authority_revision: z.number(), sources: z.array(dependencySchema), memories: z.array(dependencySchema), settled: z.boolean() });
// Marks a saved edit. It is context, never a new request.
const editNotePrefix = "Source edit note.";
const uuid = () => randomUUID();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const liveStates = new Set<Task["state"]>(["queued", "running", "waiting_for_input", "waiting_for_approval"]);
const manager = (role: string | null) => role === "owner" || role === "manager";
// Managers, and the owner of a DM, decide which notes reach retrieval.
const curates = ({ role, scope, userId }: CommandContext) => manager(role) || (scope.kind === "dm" && scope.ownerId === userId);
const pendingJobLimitPerWorkspace = 500;
const modelLeaseLimitPerScope = 2;
const deferredClaimMs = 250;
// A retryable model failure gets one more attempt per delay. Retry-After can stretch a delay up
// to the cap. The count lives in the job's data, which queue() resets for every new turn.
const modelRetryDelaysMs = [1_000, 5_000];
const maxRetryAfterMs = 60_000;
const modelJobSchema = z.object({ retries: z.number().int().nonnegative().default(0) });
// Recent chat messages the check reads for "hold off" style restrictions.
const checkMessageLimit = 30;
const checkMessageBytes = 2_000;
// A held job is released in bounded batches with exponential backoff, and never more often
// than this. Without a floor a workspace whose scope is permanently inactive would re-hold
// the same jobs on every sweep.
const heldReleaseBatchSize = 20;
const heldReleaseBackoffMs = [1_000, 5_000, 30_000, 120_000];
// A job held by an authority check is retried on this cadence. The sweep respects ready_at,
// so a permanently removed member does not re-run the check on every claim.
const authorityHoldBackoffMs = 60_000;
const scopeSourceWindowLimit = 300;
const activeMemoryLimitPerScope = 20;
const candidateMemoryLimitPerScope = 20;
const routineLimitPerScope = 20;
const routineFailureLimit = 3;
// Passive capture bounds. Sources over the retention cap are pruned oldest-first, and pure
// passive messages stop being captured once a scope has captured this many in the window.
// Both are overridable per store through StoreOptions.
const passiveSourceLimitPerScope = 1000;
const passiveFloodWindowMs = 60_000;
const passiveFloodMaxCaptures = 60;
const passivePruneBatchSize = 200;
// One view response carries at most this many task records, newest first. Older scopes
// silently drop anything past the cap and report it through the view's limited field.
const viewTaskLimit = 200;

async function rows<T>(db: Db, sql: string, parameters: unknown[], schema: z.ZodType<T>): Promise<T[]> {
  const result = await db.query<Record<string, unknown>>(sql, parameters);
  return result.rows.map(row => schema.parse(row));
}
async function records<T>(db: Db, table: Table, schema: z.ZodType<T>, clause: string, parameters: unknown[]): Promise<T[]> {
  const result = await db.query<{ data: unknown }>(`SELECT data FROM ${table} WHERE workspace_id=$workspace AND ${clause}`, parameters);
  return result.rows.map(row => schema.parse(row.data));
}
async function save<T extends { id: string }>(db: Db, table: Table, value: T): Promise<void> {
  await db.query(`UPDATE ${table} SET data=$2 WHERE workspace_id=$workspace AND id=$1`, [value.id, JSON.stringify(value)]);
}
function first<T>(items: T[]): T {
  const value = items[0];
  if (!value) throw new Error("Record unavailable");
  return value;
}
// The routine whose scheduled run this task is. A reply hands the task to the person who sent it.
const routineOf = (task: Task) => task.requesterId.startsWith("routine:") ? task.requesterId.slice(8) : null;
async function routineFor(db: Db, task: Task): Promise<Routine | undefined> {
  const routineId = routineOf(task);
  return routineId ? (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [task.scopeId, routineId]))[0] : undefined;
}
// Results of connector calls, the only tool results that carry outside content.
function connectorResults(entries: Transcript[]) {
  const blocks = entries.flatMap(entry => entry.content);
  const calls = new Set(blocks.flatMap(block => block.type === "tool_use" && !isInternalTool(block.name) ? [block.id] : []));
  return blocks.flatMap(block => block.type === "tool_result" && calls.has(block.tool_use_id) ? [block] : []);
}
async function taskRecord(db: Db, scopeId: string, taskId: string): Promise<Task> {
  return first(await records(db, "tasks", taskSchema, "scope_id=$1 AND id=$2", [scopeId, taskId]));
}
async function roleFor(db: Db, scopeId: string, userId: string): Promise<"owner" | "manager" | "member" | null> {
  const result = await rows(db, "SELECT role FROM memberships WHERE workspace_id=$workspace AND scope_id=$1 AND user_id=$2", [scopeId, userId], z.object({ role: z.enum(["owner", "manager", "member"]) }));
  return result[0]?.role ?? null;
}
// A forgotten source keeps neither its text nor who sent it.
function scrubbed(source: Source): Source {
  const { authorId: _id, authorName: _name, ...rest } = source;
  return { ...rest, text: "[Source removed]", revision: source.revision + 1 };
}
// Latest captured display name in this scope. Forgotten sources no longer supply one.
async function authorName(db: Db, scopeId: string, userId: string): Promise<string | undefined> {
  const found = await rows(db, "SELECT data->>'authorName' AS name FROM sources WHERE workspace_id=$workspace AND scope_id=$1 AND NOT deleted AND data->>'authorId'=$2 AND data->>'authorName' IS NOT NULL ORDER BY CAST(data->>'capturedAt' AS INTEGER) DESC LIMIT 1", [scopeId, userId], z.object({ name: z.string() }));
  return found[0]?.name;
}
async function append(db: Db, task: Task, transcript: Transcript): Promise<number> {
  const result = await rows(db, "INSERT INTO transcripts(workspace_id,scope_id,task_id,sequence,data) SELECT $1,$2,$3,COALESCE(MAX(sequence),0)+1,$4 FROM transcripts WHERE workspace_id=$workspace AND task_id=$3 RETURNING sequence", [task.workspaceId, task.scopeId, task.id, JSON.stringify(transcript)], z.object({ sequence: z.number() }));
  return first(result).sequence;
}
async function history(db: Db, taskId: string): Promise<Transcript[]> {
  const result = await db.query<{ data: unknown }>("SELECT data FROM transcripts WHERE workspace_id=$workspace AND task_id=$1 ORDER BY sequence", [taskId]);
  return result.rows.map(row => transcriptSchema.parse(row.data));
}
async function event(db: Db, scope: Scope, taskId: string | null, actorId: string | null, kind: string, detail: z.infer<typeof eventSchema>["detail"], at: number): Promise<void> {
  const value: AuditEvent = { id: uuid(), scopeId: scope.id, taskId, actorId, kind, detail, at };
  await db.query("INSERT INTO events(workspace_id,scope_id,task_id,id,data) VALUES($1,$2,$3,$4,$5)", [scope.workspaceId, scope.id, taskId, value.id, JSON.stringify(value)]);
}
async function pendingJobs(db: Db): Promise<number> {
  return first(await rows(db, "SELECT count(*) AS count FROM jobs WHERE workspace_id=$workspace AND state IN ('ready','leased')", [], z.object({ count: z.coerce.number().int() }))).count;
}
async function queue(db: Db, scope: Scope, taskId: string | null, kind: Job["kind"], entityId: string, data: unknown, now: number): Promise<void> {
  const existing = await rows(db, "SELECT state FROM jobs WHERE workspace_id=$workspace AND kind=$1 AND entity_id=$2", [kind, entityId], z.object({ state: z.string() }));
  if (existing[0]?.state === "ready" || existing[0]?.state === "leased") return;
  const state = await pendingJobs(db) >= pendingJobLimitPerWorkspace ? "held" : "ready";
  await db.query("INSERT INTO jobs(workspace_id,scope_id,task_id,id,entity_id,kind,data,state,ready_at) VALUES($1,$2,$3,$4,$5,$6,$7,$9,$8) ON CONFLICT(workspace_id,kind,entity_id) DO UPDATE SET state=$9,ready_at=$8,data=$7,token=NULL,worker_id=NULL,expires_at=NULL WHERE jobs.state IN ('done','held')", [scope.workspaceId, scope.id, taskId, uuid(), entityId, kind, JSON.stringify(data), now, state]);
  if (state === "held") {
    if (taskId && kind !== "delivery") { const task = await taskRecord(db, scope.id, taskId); if (liveStates.has(task.state)) await save(db, "tasks", { ...task, state: "blocked", reason: "Workspace pending-job limit reached. Resume after capacity becomes available." }); }
    await event(db, scope, taskId, null, "queue_capacity_held", { kind, limit: pendingJobLimitPerWorkspace }, now);
  }
}
async function notice(db: Db, scope: Scope, task: Task | null, text: string, now: number, buttons: Delivery["buttons"] = [], purpose?: Delivery["purpose"], format?: Delivery["format"], rest?: string[]): Promise<void> {
  const delivery: Delivery = { id: uuid(), scopeId: scope.id, taskId: task?.id ?? null, chatId: scope.chatId, topicId: task?.topicId ?? null, text, buttons, messageId: null, ...(purpose ? { purpose } : {}), ...(format ? { format } : {}), ...(rest?.length ? { rest } : {}) };
  await queue(db, scope, task?.id ?? null, "delivery", delivery.id, delivery, now);
}

// One durable progress message per task. Never post a late working notice after the answer.
async function progress(db: Db, scope: Scope, task: Task, text: string, now: number, delayMs = 0): Promise<void> {
  // A scheduled run posts only its outcome, so that it can also post nothing.
  if (routineOf(task)) return;
  const id = `progress:${task.id}`;
  const existing = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND kind='delivery' AND entity_id=$1", [id], jobRowSchema))[0];
  if (existing?.state === "leased") return;
  const previous = existing ? deliverySchema.parse(existing.data) : undefined;
  const active = task.state === "queued" || task.state === "running";
  const delivery: Delivery = { id, scopeId: scope.id, taskId: task.id, chatId: scope.chatId, topicId: task.topicId, text, buttons: active ? [{ text: "Stop", data: `stop:${task.id}` }] : [], messageId: previous?.messageId ?? null, purpose: "progress" };
  if (existing?.state === "done" && previous?.text === delivery.text && JSON.stringify(previous.buttons) === JSON.stringify(delivery.buttons)) return;
  if (!active && delivery.messageId === null) {
    if (existing) await db.query("UPDATE jobs SET state='done',data=$2 WHERE workspace_id=$workspace AND id=$1", [existing.id, JSON.stringify(delivery)]);
    return;
  }
  if (existing?.state === "ready") await db.query("UPDATE jobs SET data=$2 WHERE workspace_id=$workspace AND id=$1", [existing.id, JSON.stringify(delivery)]);
  await queue(db, scope, task.id, "delivery", id, delivery, now);
  if (delayMs) await db.query("UPDATE jobs SET ready_at=$2 WHERE workspace_id=$workspace AND kind='delivery' AND entity_id=$1 AND state='ready'", [id, now + delayMs]);
}

// A model reservation counts against the workspace, scope and task budgets together.
async function moveBudget(db: Db, task: Task, held: number, spent: number): Promise<void> {
  await db.query("UPDATE workspaces SET held=held+$1,spent=spent+$2 WHERE id=$workspace", [held, spent]);
  await db.query("UPDATE scopes SET held=held+$2,spent=spent+$3 WHERE workspace_id=$workspace AND id=$1", [task.scopeId, held, spent]);
  await db.query("UPDATE tasks SET held=held+$2,spent=spent+$3 WHERE workspace_id=$workspace AND id=$1", [task.id, held, spent]);
}

async function holdJob(db: Db, jobId: string, readyAt: number): Promise<void> {
  await db.query("UPDATE jobs SET state='held',ready_at=$2 WHERE workspace_id=$workspace AND id=$1", [jobId, readyAt]);
}

function settledProgress(task: Task): string {
  if (task.state === "completed") return "Finished. My answer is below.";
  if (task.state === "waiting_for_input") return "Waiting for your reply.";
  if (task.state === "stopping") return "Stopping. An operation may still be in flight.";
  return "I'm not working on this right now.";
}

export async function migrateDatabase(target: string | D1Database): Promise<void> {
  // The local-SQLite backend lives in ./connection.js alongside node:sqlite/node:fs
  // imports, which must never load inside the edge worker. It is imported lazily so
  // the D1 path (and the edge bundle) never pulls it in.
  const connection = typeof target === "string" ? (await import("./connection.js")).connectDatabase(target) : connectD1Database(target);
  try { await connection.migrate(); }
  finally { await connection.close(); }
}

function assertBackend(options: StoreOptions): void {
  if (options.databasePath && options.d1) throw new Error("Store accepts either databasePath or d1, not both");
  if (!options.databasePath && !options.d1) throw new Error("Store requires either databasePath or d1 database");
  if (options.d1 && !isD1Database(options.d1)) throw new Error("Store requires a Cloudflare D1 database binding for d1");
}

class SQLiteStore implements Store {
  readonly connection: Connection | D1Connection;
  private authority: AuthorityVerifier | null = null;
  readonly options: StoreOptions;
  readonly now: () => number;
  readonly passiveCaps: { sourceLimit: number; floodWindowMs: number; floodMaxCaptures: number };
  constructor(options: StoreOptions, connection: Connection | D1Connection) {
    this.options = options;
    this.now = options.clock ?? Date.now;
    this.connection = connection;
    this.passiveCaps = {
      sourceLimit: options.passiveSourceLimitPerScope ?? passiveSourceLimitPerScope,
      floodWindowMs: options.passiveFloodWindowMs ?? passiveFloodWindowMs,
      floodMaxCaptures: options.passiveFloodMaxCaptures ?? passiveFloodMaxCaptures,
    };
  }
  bindAuthority(authority: AuthorityVerifier): void {
    this.authority = authority;
  }
  // Dispatches to the D1 gate without touching ./connection.js (which imports
  // node:sqlite/node:fs and must never load on the edge), and to the full
  // BEGIN IMMEDIATE transaction on Node. The dynamic import below is only ever
  // reached on the local-SQLite path; bundlers keep it a separate chunk.
  async isolated<T>(operation: () => Promise<T>): Promise<T> {
    const connection = this.connection;
    if ("isD1" in connection && connection.isD1) {
      return inD1Transaction(connection, operation);
    }
    const { inDatabaseTransaction } = await import("./connection.js");
    return inDatabaseTransaction(connection as Connection, operation);
  }
  async transact<T>(workspaceId: string, operation: (db: Db) => Promise<T>): Promise<T> {
    return this.isolated(() => operation(this.connection.context(workspaceId)));
  }
  async locate(scopeId: string): Promise<Location> {
    return first(await this.connection.discover("SELECT workspace_id,id AS scope_id FROM scopes WHERE id=$1", [scopeId], locationSchema));
  }
  async scopeTransaction<T>(scopeId: string, operation: (db: Db, scope: Scope) => Promise<T>): Promise<T> {
    const location = await this.locate(scopeId);
    return this.transact(location.workspace_id, async db => operation(db, first(await records(db, "scopes", scopeSchema, "id=$1", [scopeId]))));
  }
  async seed(input: Seed): Promise<void> {
    await this.transact(input.workspaceId, async db => {
      await db.query("INSERT INTO workspaces(id,bot_id,owner_id,name,budget) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING", [input.workspaceId, input.botId, input.ownerId, input.name, input.budgetMicros]);
      for (const raw of input.scopes) {
        const scope = scopeSchema.parse(raw);
        if (scope.workspaceId !== input.workspaceId) throw new Error("Scope tenant mismatch");
        await db.query("INSERT INTO scopes(workspace_id,id,bot_id,chat_id,data) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,id) DO NOTHING", [input.workspaceId, scope.id, input.botId, scope.chatId, JSON.stringify(scope)]);
        await db.query("INSERT INTO bindings(workspace_id,scope_id,bot_id,chat_id) VALUES($1,$2,$3,$4) ON CONFLICT(bot_id,chat_id) DO NOTHING", [input.workspaceId, scope.id, input.botId, scope.chatId]);
      }
      for (const membership of input.memberships) await db.query("INSERT INTO memberships(workspace_id,scope_id,user_id,role) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [input.workspaceId, membership.scopeId, membership.userId, membership.role]);
      for (const raw of input.grants) {
        const grant = grantSchema.parse(raw);
        await db.query("INSERT INTO grants(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [input.workspaceId, grant.scopeId, grant.id, JSON.stringify(grant)]);
      }
    });
  }
  async resolveChat(botId: string, chatId: string): Promise<Scope | null> {
    const result = await this.connection.discover("SELECT workspace_id,scope_id FROM bindings WHERE bot_id=$1 AND chat_id=$2", [botId, chatId], locationSchema);
    const location = result[0] ?? null;
    return location ? this.transact(location.workspace_id, async db => (await records(db, "scopes", scopeSchema, "id=$1", [location.scope_id]))[0] ?? null) : null;
  }
  async scopes(userId: string): Promise<Scope[]> {
    const result = await this.connection.discover("SELECT workspace_id,scope_id FROM memberships WHERE user_id=$1", [userId], locationSchema);
    const found: Scope[] = [];
    for (const location of result) {
      if (this.options.workspaceIds && !this.options.workspaceIds.includes(location.workspace_id)) continue;
      const scope = await this.scopeTransaction(location.scope_id, async (db, scope) => (await roleFor(db, scope.id, userId)) && (scope.kind !== "dm" || scope.ownerId === userId) ? scope : null);
      if (scope) found.push(scope);
    }
    return found;
  }
  async authorize(db: Db, scope: Scope, userId: string): Promise<"owner" | "manager" | "member"> {
    const role = await roleFor(db, scope.id, userId);
    if (!role || (scope.kind === "dm" && scope.ownerId !== userId)) throw new Error("Access denied");
    return role;
  }
  async taskView(db: Db, scope: Scope, task: Task): Promise<TaskView> {
    const effectRows = await rows(db, "SELECT data,redacted FROM effects WHERE workspace_id=$workspace AND task_id=$1", [task.id], z.object({ data: effectSchema, redacted: z.boolean() }));
    const effects = effectRows.map(row => row.redacted ? this.redactedEffect(row.data) : row.data);
    return taskViewSchema.parse({ task, effects, events: await records(db, "events", eventSchema, "task_id=$1 ORDER BY data->>'at',id", [task.id]), sources: await this.taskSources(db, scope, task) });
  }
  // A task's visible sources are the records behind its finding, not the scope's whole
  // collection. Membership matches the model-input rule: records the task owns (tool
  // receipts), captures linked to the task through message rows, attachments captured with
  // a linked message, and citations the answer relied on. Other members' chatter in the
  // scope stays out of view even when the model window included it. The attachment arm
  // correlates on messages per candidate row, which the messages_task index keeps cheap.
  async taskSources(db: Db, scope: Scope, task: Task): Promise<Source[]> {
    return await records(db, "sources", sourceSchema, `scope_id=$1 AND NOT deleted AND (
      task_id=$2
      OR id IN (SELECT m.source_id FROM messages m WHERE m.workspace_id=$workspace AND m.scope_id=$1 AND m.task_id=$2 AND m.source_id IS NOT NULL)
      OR EXISTS (
        SELECT 1 FROM messages m JOIN sources linked ON linked.id=m.source_id AND linked.workspace_id=m.workspace_id
        WHERE m.workspace_id=$workspace AND m.scope_id=$1 AND m.task_id=$2 AND (
          sources.id=m.source_id
          OR (sources.data->>'kind'='text_file' AND sources.data->>'messageId'=linked.data->>'messageId' AND sources.data->>'capturedAt'=linked.data->>'capturedAt')
        )
      )
      OR id IN (SELECT value FROM json_each($3))
    ) ORDER BY data->>'capturedAt',id`, [scope.id, task.id, JSON.stringify(task.result?.sourceIds ?? [])]);
  }
  redactedEffect(effect: Effect): Effect {
    const removed = "[Content removed]";
    return { ...effect, reason: effect.reason === null ? null : removed, ...(effect.check ? { check: { ...effect.check, reason: removed } } : {}), call: effect.call.name === "memory" ? { ...effect.call, input: { ...effect.call.input, content: null } } : effect.call.name === "schedule" ? { ...effect.call, input: { ...effect.call.input, instruction: null } } : effect.call.name === "github_create_issue" ? { ...effect.call, input: { repository: effect.call.input.repository, title: "[Content removed]", body: "[Content removed]", labels: [] } } : effect.call.name === "notion_search" ? { ...effect.call, input: { query: "[Content removed]" } } : effect.call.name === "github_search_issues" ? { ...effect.call, input: { repository: effect.call.input.repository, query: "[Content removed]" } } : effect.call, result: effect.result === null ? null : "[Effect content removed following source invalidation]" };
  }
  async view(scopeId: string, userId: string, targetTaskId?: string): Promise<WorkspaceView> {
    return this.scopeTransaction(scopeId, async (db, scope) => {
      const role = await this.authorize(db, scope, userId);
      // One response carries at most viewTaskLimit records. The Mini App polls this endpoint,
      // so an uncapped response grows without bound on long-lived scopes; truncation is
      // disclosed through the view's limited field.
      const tasks = await records(db, "tasks", taskSchema, "scope_id=$1 ORDER BY data->>'createdAt' DESC LIMIT $2", [scopeId, viewTaskLimit + 1]);
      const usage = first(await rows(db, "SELECT held,spent FROM scopes WHERE workspace_id=$workspace AND id=$1", [scopeId], totalsSchema));
      const selectedTasks = tasks.slice(0, viewTaskLimit);
      if (targetTaskId && !selectedTasks.some(task => task.id === targetTaskId)) {
        const target = (await records(db, "tasks", taskSchema, "scope_id=$1 AND id=$2", [scopeId, targetTaskId]))[0];
        if (target) selectedTasks.push(target);
      }
      const taskViews: TaskView[] = [];
      for (const task of selectedTasks) taskViews.push(await this.taskView(db, scope, task));
      return workspaceViewSchema.parse({ scope, role, tasks: taskViews, memories: await records(db, "memories", memorySchema, "scope_id=$1", [scopeId]), routines: await records(db, "routines", routineSchema, "scope_id=$1", [scopeId]), grants: await records(db, "grants", grantSchema, "scope_id=$1", [scopeId]), usage: { heldMicros: usage.held, spentMicros: usage.spent, simulated: this.options.simulated }, limited: tasks.length > viewTaskLimit });
    });
  }
  async connectRepositoryGrants(scopeId: string, userId: string, connectionId: string, connectionVersion: number, repositories: string[]): Promise<void> {
    const names = z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).max(500).parse(repositories);
    z.string().min(1).max(128).parse(connectionId);
    z.number().int().positive().parse(connectionVersion);
    await this.scopeTransaction(scopeId, async (db, scope) => {
      const role = await this.authorize(db, scope, userId);
      if (role === "member" || !scope.active) throw new Error("Connector management denied");
      const grants = await records(db, "grants", grantSchema, "scope_id=$1", [scopeId]);
      for (const grant of grants.filter(item => item.kind !== "notion_scope")) await save(db, "grants", { ...grant, active: false, revision: grant.revision + 1 });
      for (const repository of new Set(names)) {
        const previous = grants.find(item => item.kind !== "notion_scope" && item.connectionId === connectionId && item.repository === repository);
        const grant = grantSchema.parse({ id: previous?.id ?? uuid(), scopeId, repository, read: true, write: true, active: true, revision: (previous?.revision ?? 0) + 1, connectionId, connectionVersion });
        await db.query("INSERT INTO grants(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO UPDATE SET data=excluded.data", [scope.workspaceId, scopeId, grant.id, JSON.stringify(grant)]);
      }
      await this.fenceScope(db, scope, "Connector authorization changed.");
      await event(db, scope, null, userId, "connector_grants_connected", { connectionId, connectionVersion, repositories: names }, this.now());
    });
  }
  async connectNotionGrant(scopeId: string, userId: string, connectionId: string, connectionVersion: number, notionWorkspaceId: string): Promise<void> {
    await this.scopeTransaction(scopeId, async (db, scope) => {
      if (await this.authorize(db, scope, userId) === "member" || !scope.active) throw new Error("Connector management denied");
      const grants = await records(db, "grants", grantSchema, "scope_id=$1", [scopeId]);
      for (const grant of grants.filter(item => item.kind === "notion_scope")) await save(db, "grants", { ...grant, active: false, revision: grant.revision + 1 });
      const previous = grants.find(item => item.kind === "notion_scope" && item.connectionId === connectionId);
      const grant = grantSchema.parse({ kind: "notion_scope", id: previous?.id ?? uuid(), scopeId, read: true, active: true, revision: (previous?.revision ?? 0) + 1, connectionId, connectionVersion, notionWorkspaceId });
      await db.query("INSERT INTO grants(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO UPDATE SET data=excluded.data", [scope.workspaceId, scopeId, grant.id, JSON.stringify(grant)]);
      await this.fenceScope(db, scope, "Notion authorization changed.");
      await event(db, scope, null, userId, "notion_grant_connected", { connectionId, connectionVersion, notionWorkspaceId }, this.now());
    });
  }
  async disconnectRepositoryGrants(scopeId: string, userId: string, connectionId: string): Promise<void> {
    await this.scopeTransaction(scopeId, async (db, scope) => {
      if (await this.authorize(db, scope, userId) === "member") throw new Error("Connector management denied");
      for (const grant of await records(db, "grants", grantSchema, "scope_id=$1", [scopeId])) if (grant.connectionId === connectionId) await save(db, "grants", { ...grant, active: false, revision: grant.revision + 1 });
      await this.fenceScope(db, scope, "Connector disconnected.");
      await event(db, scope, null, userId, "connector_grants_disconnected", { connectionId }, this.now());
    });
  }
  async task(scopeId: string, userId: string, taskId: string): Promise<TaskView> {
    return this.scopeTransaction(scopeId, async (db, scope) => { await this.authorize(db, scope, userId); return this.taskView(db, scope, await taskRecord(db, scopeId, taskId)); });
  }
  async createTask(db: Db, scope: Scope, userId: string, instruction: string, topicId: number | null, budget = this.options.taskBudgetMicros): Promise<Task> {
    const task: Task = { id: uuid(), workspaceId: scope.workspaceId, scopeId: scope.id, requesterId: userId, topicId, instruction, state: "queued", revision: 1, epoch: 0, turns: 0, maxTurns: this.options.maxTurns, budgetMicros: budget, result: null, reason: null, createdAt: this.now() };
    await db.query("INSERT INTO tasks(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4)", [scope.workspaceId, scope.id, task.id, JSON.stringify(task)]);
    await append(db, task, { role: "user", content: [{ type: "text", text: instruction }] });
    await event(db, scope, task.id, userId, "task_started", { revision: task.revision }, this.now());
    await queue(db, scope, task.id, "model", task.id, {}, this.now());
    await progress(db, scope, task, "I'm still working on this.", this.now(), 8000);
    return task;
  }
  async admissionReason(db: Db, requiredJobs: number): Promise<string | null> {
    return await pendingJobs(db) + requiredJobs > pendingJobLimitPerWorkspace ? "Workspace pending-job limit reached." : null;
  }
  async command(input: CommandInput): Promise<Receipt> {
    const command = commandSchema.parse(input.command);
    return this.scopeTransaction(input.scopeId, (db, scope) => this.commandIn(db, scope, { ...input, command }));
  }
  async commandIn(db: Db, scope: Scope, input: CommandInput, chat?: ChatOrigin): Promise<Receipt> {
    const previous = await rows(db, "SELECT hash,receipt FROM commands WHERE workspace_id=$workspace AND scope_id=$1 AND user_id=$2 AND key=$3", [scope.id, input.userId, input.key], z.object({ hash: z.string(), receipt: receiptSchema }));
    const hash = digest(input.command);
    if (previous[0]) return previous[0].hash === hash ? { ...previous[0].receipt, kind: "duplicate" } : { kind: "denied", message: "Command key already identifies a different action." };
    let receipt: Receipt;
    const role = await roleFor(db, scope.id, input.userId);
    if (!role || (scope.kind === "dm" && scope.ownerId !== input.userId)) receipt = { kind: "denied", message: "Access denied." };
    else receipt = await this.applyCommand(db, scope, input.userId, role, input.command, chat);
    await db.query("INSERT INTO commands(workspace_id,scope_id,user_id,key,hash,receipt) VALUES($1,$2,$3,$4,$5,$6)", [scope.workspaceId, scope.id, input.userId, input.key, hash, JSON.stringify(receipt)]);
    return receipt;
  }
  async invalidateEffects(db: Db, scope: Scope, task: Task, reason: string): Promise<void> {
    const effects = await records(db, "effects", effectSchema, "task_id=$1", [task.id]);
    for (const effect of effects) {
      if (["prepared", "waiting_for_approval", "ready"].includes(effect.state)) {
        await save(db, "effects", { ...effect, state: "denied", reason, result: reason });
        await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND kind='effect' AND entity_id=$1", [effect.id]);
        // A check still running keeps its lease. It finds the effect denied and only settles its cost.
        await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND kind='model' AND entity_id=$1 AND state<>'leased'", [effect.id]);
      }
    }
    await this.completeToolResults(db, scope, task);
  }
  async completeToolResults(db: Db, scope: Scope, task: Task): Promise<boolean> {
    const transcripts = await history(db, task.id);
    const lastAssistant = transcripts.findLastIndex(row => row.role === "assistant" && row.content.some(block => block.type === "tool_use"));
    if (lastAssistant < 0) return true;
    const assistant = transcripts[lastAssistant];
    if (!assistant) return true;
    const uses = assistant.content.filter(block => block.type === "tool_use");
    const results = new Set(transcripts.slice(lastAssistant + 1).flatMap(row => row.content.filter(block => block.type === "tool_result").map(block => block.tool_use_id)));
    if (uses.every(use => results.has(use.id))) return true;
    const effects = await records(db, "effects", effectSchema, "task_id=$1", [task.id]);
    const pending = uses.filter(use => !results.has(use.id)).map(use => ({ use, effect: effects.find(effect => effect.call.id === use.id) }));
    if (pending.some(({ effect }) => !effect || !["succeeded", "denied"].includes(effect.state))) return false;
    await append(db, task, { role: "user", content: pending.map(({ use, effect }) => {
      const result = bound(effect?.result ?? "Tool denied.", maxToolResultBytes, toolResultMarker);
      return { type: "tool_result", tool_use_id: use.id, content: result, is_error: effect?.state !== "succeeded" };
    }) });
    await this.flushNotes(db, task);
    return true;
  }
  async flushNotes(db: Db, task: Task): Promise<void> {
    const notes = await rows(db, "SELECT id,text FROM notes WHERE workspace_id=$workspace AND task_id=$1 ORDER BY sequence", [task.id], z.object({ id: z.string(), text: z.string() }));
    for (const note of notes) { await append(db, task, { role: "user", content: [{ type: "text", text: note.text }] }); await db.query("DELETE FROM notes WHERE workspace_id=$workspace AND id=$1", [note.id]); }
  }
  async note(db: Db, scope: Scope, task: Task, text: string): Promise<void> {
    const counter = first(await rows(db, "UPDATE tasks SET note_sequence=note_sequence+1 WHERE workspace_id=$workspace AND id=$1 RETURNING note_sequence", [task.id], z.object({ note_sequence: z.coerce.number().int().positive() })));
    await db.query("INSERT INTO notes(workspace_id,scope_id,task_id,id,at,text,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)", [scope.workspaceId, scope.id, task.id, uuid(), this.now(), text, counter.note_sequence]);
    if (await this.completeToolResults(db, scope, task)) await this.flushNotes(db, task);
  }
  async applyCommand(db: Db, scope: Scope, userId: string, role: string, command: Command, chat?: ChatOrigin): Promise<Receipt> {
    const denied = (message = "Action denied."): Receipt => ({ kind: "denied", message });
    if (!scope.active && !inactiveScopeCommands.has(command.kind)) return denied("Scope inactive.");
    const context: CommandContext = { db, scope, userId, role, denied, chat };
    switch (command.kind) {
      case "start": return this.commandStart(command, context);
      case "steer":
      case "stop":
      case "resume":
      case "cancel": return this.commandTaskControl(command, context);
      case "remember": return this.commandRemember(command, context);
      case "correct_memory":
      case "set_memory": return this.commandEditMemory(command, context);
      case "forget_sources": return this.commandForgetSources(command, context);
      case "create_routine": return this.commandCreateRoutine(command, context);
      case "set_routine": return this.commandSetRoutine(command, context);
      case "change_routine": return this.commandChangeRoutine(command, context);
      case "revoke_grant": return this.commandRevokeGrant(command, context);
      case "set_scope": return this.commandSetScope(command, context);
      default: { const unhandled: never = command; throw new Error(`Unhandled command ${JSON.stringify(unhandled)}`); }
    }
  }
  private async commandStart(command: Extract<Command, { kind: "start" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    const reason = await this.admissionReason(db, 2);
    if (reason) return denied(reason);
    const task = await this.createTask(db, scope, userId, command.instruction, command.topicId);
    return { kind: "accepted", taskId: task.id };
  }
  private async commandTaskControl(command: Extract<Command, { kind: "steer" | "stop" | "resume" | "cancel" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    const task = (await records(db, "tasks", taskSchema, "scope_id=$1 AND id=$2", [scope.id, command.taskId]))[0];
    if (!task) return denied();
    if (task.state === "canceled") return denied("Task canceled. Start a new task.");
    if (command.kind === "steer") {
      if (!liveStates.has(task.state)) { const reason = await this.admissionReason(db, 1); if (reason) return denied(reason); }
      // Replying to a scheduled run makes it that person's task, under their authority.
      const updated: Task = { ...task, requesterId: routineOf(task) ? userId : task.requesterId, epoch: task.epoch + 1, revision: task.revision + 1, state: "queued", reason: null, blocks: 0 };
      await save(db, "tasks", updated);
      await this.invalidateEffects(db, scope, updated, "Action invalidated by steering.");
      const name = await authorName(db, scope.id, userId);
      await this.note(db, scope, updated, `Instruction from ${name ? `"${name}" (${userId})` : userId}: ${command.text}`);
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND kind='model' AND entity_id=$1", [task.id]);
      await queue(db, scope, task.id, "model", task.id, {}, this.now());
      // What the person was replying to, so the write check can tell what "yes" means.
      const detail: AuditEvent["detail"] = { text: command.text, revision: updated.revision };
      if ((task.state === "completed" || task.state === "waiting_for_input") && task.result) detail.answering = bound(task.result.text, checkMessageBytes, textMarker);
      await event(db, scope, task.id, userId, "steering_recorded", detail, this.now());
      await progress(db, scope, updated, "I'm working through your update.", this.now(), 8000);
    } else if (command.kind === "stop" || command.kind === "cancel") {
      const inflight = (await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state' IN ('dispatching','unknown')", [task.id])).length;
      const running = await rows(db, "SELECT id FROM jobs WHERE workspace_id=$workspace AND task_id=$1 AND kind='model' AND state='leased' AND expires_at>$2", [task.id, this.now()], z.object({ id: z.string() }));
      const updated: Task = { ...task, epoch: task.epoch + 1, revision: task.revision + 1, state: command.kind === "cancel" ? "canceled" : inflight || running.length ? "stopping" : "paused", reason: inflight ? "An external effect is still in flight or unknown." : null };
      await save(db, "tasks", updated);
      await this.invalidateEffects(db, scope, updated, "Dispatch stopped.");
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND task_id=$1 AND kind='model' AND state='ready'", [task.id]);
      await event(db, scope, task.id, userId, command.kind === "stop" ? "stop_requested" : "task_canceled", { inFlightEffects: inflight }, this.now());
      await notice(db, scope, updated, `${updated.state === "stopping" ? "I’m stopping." : updated.state === "canceled" ? "I’ve canceled this work." : "I’ve stopped."}${inflight ? " An external action is still pending. I’ll confirm its outcome before any retry." : " Completed actions are retained."}`, this.now());
      await progress(db, scope, updated, settledProgress(updated), this.now());
    } else {
      if (!["paused", "stopping", "blocked", "failed", "waiting_for_input"].includes(task.state)) return denied("Task is not resumable.");
      const admission = await this.admissionReason(db, 1);
      if (admission) return denied(admission);
      const updated: Task = { ...task, epoch: task.epoch + 1, revision: task.revision + 1, state: "queued", reason: null, blocks: 0 };
      await save(db, "tasks", updated);
      await this.invalidateEffects(db, scope, updated, "Resume requires a fresh action check.");
      for (const effect of await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state'='unknown'", [task.id])) await queue(db, scope, task.id, "effect", effect.id, {}, this.now());
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND kind='model' AND entity_id=$1", [task.id]);
      await queue(db, scope, task.id, "model", task.id, {}, this.now());
      await event(db, scope, task.id, userId, "task_resumed", { revision: updated.revision }, this.now());
      await notice(db, scope, updated, "I'll pick this back up.", this.now(), [], "acknowledgement");
      await progress(db, scope, updated, "I'm continuing the work.", this.now(), 8000);
    }
    return { kind: "accepted", taskId: task.id };
  }
  private async commandRemember(command: Extract<Command, { kind: "remember" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!await this.evidenceAvailable(db, scope, command.evidenceIds)) return denied("Evidence unavailable in this scope.");
    // A member note without resolvable evidence stays a candidate until a manager accepts it.
    // Managers and DM owners choose their own state, and an explicit candidate request stays a candidate.
    const authoritative = curates(context);
    const state = command.candidate || (!authoritative && command.evidenceIds.length === 0) ? "candidate" : "active";
    // Rejected notes count against the candidate budget so reject churn cannot bypass the cap.
    const states = state === "candidate" ? ["candidate", "rejected"] : [state];
    const limit = state === "candidate" ? candidateMemoryLimitPerScope : activeMemoryLimitPerScope;
    const count = first(await rows(db, "SELECT count(*) AS count FROM memories WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'state' IN (SELECT value FROM json_each($2))", [scope.id, JSON.stringify(states)], z.object({ count: z.coerce.number().int() }))).count;
    if (count >= limit) return denied(`Scope ${state} memory limit reached (${limit}).`);
    const memory: Memory = { id: context.chat?.recordId ?? uuid(), scopeId: scope.id, content: command.content, evidenceIds: command.evidenceIds, revision: 1, state, authorId: userId, correctedByHuman: false };
    await db.query("INSERT INTO memories(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO NOTHING", [scope.workspaceId, scope.id, memory.id, JSON.stringify(memory)]);
    await event(db, scope, null, userId, "memory_saved", { memoryId: memory.id, state }, this.now());
    return { kind: "accepted", message: state === "candidate" ? "Saved as a candidate. A manager must accept it before it reaches retrieval." : undefined };
  }
  private async evidenceAvailable(db: Db, scope: Scope, ids: string[]): Promise<boolean> {
    const found = await records(db, "sources", sourceSchema, "scope_id=$1 AND NOT deleted AND id IN (SELECT value FROM json_each($2))", [scope.id, ids]);
    return found.length === new Set(ids).size;
  }
  private async commandEditMemory(command: Extract<Command, { kind: "correct_memory" | "set_memory" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    const memory = (await records(db, "memories", memorySchema, "scope_id=$1 AND id=$2", [scope.id, command.memoryId]))[0];
    if (!memory) return denied();
    if (command.expectedRevision !== memory.revision) return denied("Memory changed. Reload before acting.");
    const authoritative = curates(context);
    const targetState = command.kind === "correct_memory" ? "active" : command.state;
    // Invalidation is terminal at member authority. Activation is manager authority, so a member
    // correction of a pending note keeps that note pending instead of resurrecting it.
    if (!authoritative && memory.state === "invalidated" && targetState !== "invalidated") return denied("Forgotten memory stays forgotten unless a manager restores it.");
    const activating = memory.state !== "active" && targetState === "active";
    if (activating && !authoritative && command.kind === "set_memory") return denied("Only a manager can activate a note.");
    if (targetState === "rejected" && !authoritative) return denied("Only a manager can reject a note.");
    const staysPending = activating && !authoritative;
    if (activating && !staysPending) {
      const activeCount = first(await rows(db, "SELECT count(*) AS count FROM memories WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'state'='active'", [scope.id], z.object({ count: z.coerce.number().int() }))).count;
      if (activeCount >= activeMemoryLimitPerScope) return denied(`Scope active memory limit reached (${activeMemoryLimitPerScope}).`);
    }
    const added = command.kind === "correct_memory" ? command.evidenceIds ?? [] : [];
    if (!await this.evidenceAvailable(db, scope, added)) return denied("Evidence unavailable in this scope.");
    const updated: Memory = {
      ...memory, revision: memory.revision + 1, state: staysPending ? memory.state : targetState,
      ...(command.kind === "correct_memory" ? { content: command.content, correctedByHuman: true, evidenceIds: [...new Set([...memory.evidenceIds, ...added])] } : {}),
    };
    await save(db, "memories", updated);
    await this.invalidateContextDependencies(db, scope, { sourceIds: [], memoryIds: [memory.id] }, context.chat?.taskId);
    await event(db, scope, null, userId, "memory_changed", { memoryId: memory.id, revision: updated.revision }, this.now());
    return { kind: "accepted", message: staysPending ? "Correction saved. The note stays out of retrieval until a manager activates it." : undefined };
  }
  private async commandForgetSources(command: Extract<Command, { kind: "forget_sources" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!manager(context.role)) return denied("Manager authority required.");
    const sources = await records(db, "sources", sourceSchema, "scope_id=$1 AND id IN (SELECT value FROM json_each($2)) AND NOT deleted", [scope.id, command.sourceIds]);
    if (sources.length !== new Set(command.sourceIds).size) return denied("Source unavailable in this scope.");
    for (const source of sources) { await save(db, "sources", scrubbed(source)); await db.query("UPDATE sources SET deleted=true WHERE workspace_id=$workspace AND id=$1", [source.id]); }
    await this.invalidateContextDependencies(db, scope, { sourceIds: command.sourceIds, memoryIds: [] });
    await event(db, scope, null, userId, "sources_invalidated", { sourceIds: command.sourceIds }, this.now());
    return { kind: "accepted", message: "Sources and dependent context invalidated. Exact unresolved-effect payloads remain restricted to recovery. External provider copies may remain." };
  }
  private async commandCreateRoutine(command: Extract<Command, { kind: "create_routine" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    // In chat any current member manages the group's routines. The API stays manager-only.
    if (!context.chat && !manager(context.role)) return denied("Manager authority required.");
    try { new Intl.DateTimeFormat("en", { timeZone: command.timezone }).format(); } catch { return denied("Invalid timezone."); }
    const count = first(await rows(db, "SELECT count(*) AS count FROM routines WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'state'<>'revoked'", [scope.id], z.object({ count: z.coerce.number().int() }))).count;
    if (count >= routineLimitPerScope) return denied(`Scope routine limit reached (${routineLimitPerScope}).`);
    const routine: Routine = { id: context.chat?.recordId ?? uuid(), scopeId: scope.id, createdBy: userId, instruction: command.instruction, state: "active", timezone: command.timezone, nextAt: command.nextAt, intervalMs: command.intervalMs, budgetMicros: command.budgetMicros, calendar: command.calendar, onlyWhenChanged: command.onlyWhenChanged };
    await db.query("INSERT INTO routines(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,id) DO NOTHING", [scope.workspaceId, scope.id, routine.id, JSON.stringify(routine)]);
    await event(db, scope, null, userId, "routine_created", { routineId: routine.id, timezone: routine.timezone, utcOccurrence: routine.nextAt, intervalMs: routine.intervalMs, basis: "wall_clock" }, this.now());
    return { kind: "accepted", message: `Wall-clock schedule saved in ${routine.timezone}. Runs at the same local time each interval.` };
  }
  private async commandSetRoutine(command: Extract<Command, { kind: "set_routine" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!context.chat && !manager(context.role)) return denied("Manager authority required.");
    const routine = (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, command.routineId]))[0];
    if (!routine || routine.state === "revoked") return denied();
    const nextAt = command.state === "active" && routine.nextAt <= this.now() ? walkWallClockOccurrence(routine, this.now()).nextAt : routine.nextAt;
    await save(db, "routines", { ...routine, state: command.state, nextAt, ...(command.state === "active" ? { failures: 0 } : {}) });
    await event(db, scope, null, userId, "routine_changed", { routineId: routine.id, state: command.state }, this.now());
    return { kind: "accepted" };
  }
  private async commandChangeRoutine(command: Extract<Command, { kind: "change_routine" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!context.chat && !manager(context.role)) return denied("Manager authority required.");
    const routine = (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, command.routineId]))[0];
    if (!routine || routine.state === "revoked") return denied();
    const rewritten = command.instruction !== undefined && command.instruction !== routine.instruction;
    await save(db, "routines", {
      ...routine, ...command.schedule, ...(command.schedule ? { calendar: command.schedule.calendar } : {}),
      instruction: command.instruction ?? routine.instruction, onlyWhenChanged: command.onlyWhenChanged ?? routine.onlyWhenChanged,
      // A different task starts with no earlier result and no failures.
      ...(rewritten ? { lastResult: undefined, failures: 0, editedBy: userId } : {}),
    });
    await event(db, scope, null, userId, "routine_changed", { routineId: routine.id, instruction: rewritten, schedule: command.schedule !== undefined }, this.now());
    return { kind: "accepted" };
  }
  private async commandRevokeGrant(command: Extract<Command, { kind: "revoke_grant" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!manager(context.role)) return denied("Manager authority required.");
    const grant = (await records(db, "grants", grantSchema, "scope_id=$1 AND id=$2", [scope.id, command.grantId]))[0];
    if (!grant) return denied();
    await save(db, "grants", { ...grant, active: false, revision: grant.revision + 1 });
    await this.fenceScope(db, scope, "Connector grant revoked.");
    await event(db, scope, null, userId, "grant_revoked", { grantId: grant.id }, this.now());
    return { kind: "accepted" };
  }
  private async commandSetScope(command: Extract<Command, { kind: "set_scope" }>, context: CommandContext): Promise<Receipt> {
    const { db, scope, userId, denied } = context;
    if (!manager(context.role)) return denied("Manager authority required.");
    if (command.workspacePublic !== undefined) {
      const owner = first(await rows(db, "SELECT owner_id FROM workspaces WHERE id=$workspace AND id=$1", [scope.workspaceId], z.object({ owner_id: z.string() })));
      if (owner.owner_id !== userId) return denied("Only the current workspace owner can change workspace sharing.");
    }
    const { kind: _kind, ...changes } = command;
    const validScope: Scope = { ...scope, ...changes, policyRevision: scope.policyRevision + 1 };
    await save(db, "scopes", validScope);
    await this.fenceScope(db, validScope, "Scope policy changed.");
    if (!validScope.active) for (const routine of await records(db, "routines", routineSchema, "scope_id=$1 AND data->>'state'='active'", [scope.id])) await save(db, "routines", { ...routine, state: "paused" });
    await event(db, scope, null, userId, "scope_policy_changed", { revision: validScope.policyRevision, active: validScope.active, ...(command.allowRules ? { allowRules: command.allowRules } : {}) }, this.now());
    return { kind: "accepted" };
  }
  async invalidateContextDependencies(db: Db, scope: Scope, changedInputs: { sourceIds: string[]; memoryIds: string[] }, keepTaskId?: string): Promise<void> {
    const removed = new Set(changedInputs.sourceIds);
    const changedMemories = new Set(changedInputs.memoryIds);
    const tasks = await records(db, "tasks", taskSchema, "workspace_id=$1", [scope.workspaceId]);
    const linkedInputs = await rows(db, `SELECT DISTINCT m.task_id FROM messages m
      JOIN sources linked ON linked.id=m.source_id AND linked.workspace_id=m.workspace_id AND linked.scope_id=m.scope_id
      JOIN sources removed ON removed.workspace_id=m.workspace_id AND removed.scope_id=m.scope_id AND (
        removed.id=linked.id OR (removed.data->>'kind'='text_file' AND removed.data->>'messageId'=linked.data->>'messageId' AND removed.data->>'capturedAt'=linked.data->>'capturedAt')
      ) WHERE m.workspace_id=$workspace AND removed.id IN (SELECT value FROM json_each($1)) AND m.task_id IS NOT NULL`, [changedInputs.sourceIds], z.object({ task_id: z.string() }));
    const ownedSources = await rows(db, "SELECT DISTINCT task_id FROM sources WHERE workspace_id=$workspace AND id IN (SELECT value FROM json_each($1)) AND task_id IS NOT NULL", [changedInputs.sourceIds], z.object({ task_id: z.string() }));
    const inflightEffects = changedInputs.sourceIds.length ? await rows(db, "SELECT DISTINCT task_id FROM effects WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'state' IN ('dispatching','unknown')", [scope.id], z.object({ task_id: z.string() })) : [];
    const affected = new Set([...linkedInputs, ...ownedSources, ...inflightEffects].map(input => input.task_id));
    // The task that made the change still has to answer the person who asked for it.
    const reservations = (await rows(db, "SELECT task_id,sources,memories FROM reservations WHERE workspace_id=$workspace", [], z.object({ task_id: z.string(), sources: z.array(dependencySchema), memories: z.array(dependencySchema) }))).filter(reservation => reservation.task_id !== keepTaskId);
    const sources = await rows(db, "SELECT data,task_id FROM sources WHERE workspace_id=$workspace AND NOT deleted", [], z.object({ data: sourceSchema, task_id: z.string().nullable() }));
    const memories = await records(db, "memories", memorySchema, "workspace_id=$1", [scope.workspaceId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const reservation of reservations) if (!affected.has(reservation.task_id) && (reservation.sources.some(source => removed.has(source.id)) || reservation.memories.some(memory => changedMemories.has(memory.id)))) { affected.add(reservation.task_id); changed = true; }
      for (const source of sources) if (source.task_id && affected.has(source.task_id) && !removed.has(source.data.id)) { removed.add(source.data.id); changed = true; }
      for (const memory of memories) if (!changedMemories.has(memory.id) && memory.evidenceIds.some(id => removed.has(id))) { changedMemories.add(memory.id); changed = true; }
    }
    for (const source of sources) if (removed.has(source.data.id)) { await save(db, "sources", scrubbed(source.data)); await db.query("UPDATE sources SET deleted=true WHERE workspace_id=$workspace AND id=$1", [source.data.id]); }
    for (const memory of memories) if (memory.evidenceIds.some(id => removed.has(id))) await save(db, "memories", { ...memory, content: "[Evidence removed]", state: "invalidated", revision: memory.revision + 1 });
    await db.query("UPDATE workspaces SET authority_revision=authority_revision+1 WHERE id=$workspace AND id=$1", [scope.workspaceId]);
    // A saved run result may quote what was just removed.
    for (const routine of await records(db, "routines", routineSchema, "workspace_id=$1", [scope.workspaceId])) if (routine.lastResult) await save(db, "routines", { ...routine, lastResult: undefined });
    for (const task of tasks) {
      if (!affected.has(task.id)) continue;
      const taskScope = first(await records(db, "scopes", scopeSchema, "id=$1", [task.scopeId]));
      const updated: Task = { ...task, epoch: task.epoch + 1, revision: task.revision + 1, instruction: "Continue with current authorized context.", result: null, state: liveStates.has(task.state) ? taskScope.active ? "queued" : "blocked" : task.state, reason: "Source or memory context invalidated. Exact pending-effect records remain restricted to recovery." };
      await save(db, "tasks", updated);
      await this.invalidateEffects(db, taskScope, updated, "Evidence removed.");
      await db.query("UPDATE effects SET redacted=true WHERE workspace_id=$workspace AND task_id=$1", [task.id]);
      const transcriptRows = await rows(db, "SELECT sequence,data FROM transcripts WHERE workspace_id=$workspace AND task_id=$1 ORDER BY sequence", [task.id], z.object({ sequence: z.number(), data: transcriptSchema }));
      for (const row of transcriptRows) {
        const clean: Transcript = { role: row.data.role, content: [{ type: "text", text: "[Content removed following evidence invalidation]" }] };
        await db.query("UPDATE transcripts SET data=$3 WHERE workspace_id=$workspace AND task_id=$1 AND sequence=$2", [task.id, row.sequence, JSON.stringify(clean)]);
      }
      await db.query("UPDATE events SET data=json_remove(json_set(data,'$.detail.text','[Instruction content removed]'),'$.detail.answering') WHERE workspace_id=$workspace AND task_id=$1 AND data->>'kind'='steering_recorded'", [task.id]);
      await db.query("UPDATE events SET data=json_set(data,'$.detail.reason','[Content removed]') WHERE workspace_id=$workspace AND task_id=$1 AND data->>'kind'='write_checked'", [task.id]);
      await db.query("DELETE FROM notes WHERE workspace_id=$workspace AND task_id=$1", [task.id]);
      // Held jobs are released later, so messages that may quote removed evidence are retired and wiped instead.
      await db.query("UPDATE jobs SET state='done',data=json_remove(json_set(data,'$.text','[Content removed following evidence invalidation]'),'$.rest') WHERE workspace_id=$workspace AND task_id=$1 AND kind='delivery' AND coalesce(data->>'purpose','')<>'progress'", [task.id]);
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND task_id=$1 AND (kind='model' OR (kind='delivery' AND data->>'purpose'='progress'))", [task.id]);
      if (updated.state === "queued") await queue(db, taskScope, task.id, "model", task.id, {}, this.now());
      await event(db, taskScope, task.id, null, "dependent_context_invalidated", { sourceIds: [...removed], memoryIds: [...changedMemories], revision: updated.revision }, this.now());
    }
  }
  async fenceScope(db: Db, scope: Scope, reason: string): Promise<void> {
    await db.query("UPDATE workspaces SET authority_revision=authority_revision+1 WHERE id=$workspace AND id=$1", [scope.workspaceId]);
    for (const task of await records(db, "tasks", taskSchema, "scope_id=$1", [scope.id])) {
      const updated: Task = { ...task, epoch: task.epoch + 1, revision: task.revision + 1, state: liveStates.has(task.state) ? scope.active ? "queued" : "blocked" : task.state, reason: scope.active ? task.reason : reason };
      await save(db, "tasks", updated);
      await this.invalidateEffects(db, scope, updated, reason);
      if (updated.state === "queued") {
        await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND task_id=$1 AND kind='model'", [task.id]);
        await queue(db, scope, task.id, "model", task.id, {}, this.now());
      }
    }
  }
  async membership(scopeId: string, userId: string, role: "owner" | "manager" | "member" | null): Promise<void> {
    await this.scopeTransaction(scopeId, async (db, scope) => this.membershipIn(db, scope, userId, role));
  }
  async membershipIn(db: Db, scope: Scope, userId: string, role: "owner" | "manager" | "member" | null): Promise<void> {
    const owner = first(await rows(db, "SELECT owner_id FROM workspaces WHERE id=$workspace AND id=$1", [scope.workspaceId], z.object({ owner_id: z.string() })));
    if (role && owner.owner_id === userId) role = "owner";
    if (await roleFor(db, scope.id, userId) === role) return;
    if (role) await db.query("INSERT INTO memberships(workspace_id,scope_id,user_id,role) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,scope_id,user_id) DO UPDATE SET role=$4", [scope.workspaceId, scope.id, userId, role]);
    else await db.query("DELETE FROM memberships WHERE workspace_id=$workspace AND scope_id=$1 AND user_id=$2", [scope.id, userId]);
    await this.fenceScope(db, scope, "Membership changed.");
    await event(db, scope, null, userId, "membership_changed", { role }, this.now());
  }
  async ingest(update: NormalizedUpdate): Promise<Receipt> {
    const scope = await this.resolveChat(update.botId, update.chatId);
    if (!scope) return { kind: "ignored", message: "Chat is not bound." };
    return this.scopeTransaction(scope.id, async (db, currentScope) => {
      const previous = await rows(db, "SELECT receipt FROM updates WHERE workspace_id=$workspace AND bot_id=$1 AND update_id=$2", [update.botId, update.updateId], z.object({ receipt: receiptSchema }));
      if (previous[0]) return { ...previous[0].receipt, kind: "duplicate" };
      const receipt = await this.ingestIn(db, currentScope, update);
      await db.query("INSERT INTO updates(workspace_id,scope_id,bot_id,update_id,receipt) VALUES($1,$2,$3,$4,$5)", [scope.workspaceId, scope.id, update.botId, update.updateId, JSON.stringify(receipt)]);
      return receipt;
    });
  }
  async ingestIn(db: Db, scope: Scope, update: NormalizedUpdate): Promise<Receipt> {
    if (update.kind === "migration") {
      const existing = await this.connection.discover("SELECT workspace_id,scope_id FROM bindings WHERE bot_id=$1 AND chat_id=$2", [update.botId, update.newChatId], locationSchema);
      if (existing[0] && existing[0].scope_id !== scope.id) return { kind: "denied", message: "Destination chat already bound." };
      await db.query("INSERT INTO bindings(workspace_id,scope_id,bot_id,chat_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [scope.workspaceId, scope.id, update.botId, update.newChatId]);
      const migrated: Scope = { ...scope, chatId: update.newChatId };
      await db.query("UPDATE scopes SET chat_id=$2,data=$3 WHERE workspace_id=$workspace AND id=$1", [scope.id, update.newChatId, JSON.stringify(migrated)]);
      await db.query("UPDATE jobs SET data=json_set(data,'$.chatId',$2) WHERE workspace_id=$workspace AND scope_id=$1 AND kind='delivery' AND state IN ('ready','held')", [scope.id, update.newChatId]);
      await event(db, migrated, null, null, "chat_migrated", { previousChatId: update.chatId, chatId: update.newChatId }, this.now());
      return { kind: "accepted" };
    }
    if (update.kind === "membership") {
      await this.membershipIn(db, scope, update.userId, update.role);
      if (update.botRemoved) {
        const inactive: Scope = { ...scope, active: false, policyRevision: scope.policyRevision + 1 };
        await save(db, "scopes", inactive);
        await this.fenceScope(db, inactive, "Bot removed from scope.");
        for (const routine of await records(db, "routines", routineSchema, "scope_id=$1 AND data->>'state'='active'", [scope.id])) await save(db, "routines", { ...routine, state: "paused" });
      }
      return { kind: "accepted" };
    }
    if (update.kind === "callback") {
      const [action, reference, extra] = update.data.split(":");
      if (!reference || extra) return { kind: "denied", message: "Invalid callback." };
      // Buttons sent by earlier versions can still be tapped.
      if (action === "approve" || action === "deny") return { kind: "denied", message: "Approve and Deny are no longer used. Reply to ask again." };
      const command: Command | null = action === "stop" || action === "resume" || action === "cancel" ? { kind: action, taskId: reference } : null;
      if (!command) return { kind: "denied", message: "Invalid callback." };
      return this.commandIn(db, scope, { scopeId: scope.id, userId: update.userId, key: `telegram:${update.botId}:${update.updateId}`, command });
    }
    if (!scope.active || !update.userId || !await roleFor(db, scope.id, update.userId) || (scope.kind === "dm" && scope.ownerId !== update.userId)) return { kind: "ignored", message: "Collection inactive or actor unavailable." };
    if (this.now() < scope.collectedSince) return { kind: "ignored", message: "Collection has not started." };
    const referenceRows = await rows(db, "SELECT task_id,source_id FROM messages WHERE workspace_id=$workspace AND scope_id=$1 AND message_id=$2 ORDER BY (chat_id=$3) DESC LIMIT 1", [scope.id, update.messageId, update.chatId], z.object({ task_id: z.string().nullable(), source_id: z.string().nullable() }));
    const existing = referenceRows[0];
    if (update.edited) {
      if (existing?.source_id) {
        const source = (await records(db, "sources", sourceSchema, "id=$1 AND NOT deleted", [existing.source_id]))[0];
        if (!source) return { kind: "ignored", message: "Removed source remains removed." };
        if (source.text !== update.text) {
          const replacement = { ...source, text: update.text, revision: source.revision + 1 };
          await save(db, "sources", replacement);
          for (const memory of await records(db, "memories", memorySchema, "scope_id=$1", [scope.id])) if (memory.evidenceIds.includes(source.id)) await save(db, "memories", { ...memory, state: "invalidated", revision: memory.revision + 1 });
          await db.query("UPDATE workspaces SET authority_revision=authority_revision+1 WHERE id=$workspace AND id=$1", [scope.workspaceId]);
          if (existing.task_id) {
            const task = await taskRecord(db, scope.id, existing.task_id);
            await this.note(db, scope, task, `${editNotePrefix} Previous text: ${source.text}\nEdited text: ${update.text}\nThis edit is context only. It does not change task instructions.`);
            await event(db, scope, task.id, update.userId, "source_edited", { sourceId: source.id, revision: replacement.revision, instructionChanged: false }, this.now());
          }
        }
      }
      return { kind: "ignored", message: "Edit stored as context only. Reply to steer." };
    }
    if (existing) return { kind: "duplicate", ...(existing.task_id ? { taskId: existing.task_id } : {}) };
    // Classification reads only. The reply lookup, address checks, file presence and command
    // match are computed before capture so the flood gate sees the same verdict the receipt
    // will, and a skipped capture leaves no source or message row behind.
    const now = this.now();
    const reply = update.replyTo === null ? null : (await rows(db, "SELECT task_id,source_id FROM messages WHERE workspace_id=$workspace AND scope_id=$1 AND message_id=$2 ORDER BY (chat_id=$3) DESC LIMIT 1", [scope.id, update.replyTo, update.chatId], z.object({ task_id: z.string().nullable(), source_id: z.string().nullable() })))[0];
    const linked = reply?.task_id ?? null;
    const addressed = update.mentioned || scope.kind === "dm" || reply?.source_id === null;
    const greeting = !linked && !update.file && addressed ? greetingReply(update.text) : null;
    const match = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(update.text.trim());
    // Pure passive: not a task reply, not addressed, no parsed file, no command match.
    const passive = !linked && !addressed && !update.file && !match;
    if (passive) {
      const recent = first(await rows(db, "SELECT count(*) AS count FROM sources WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'kind' IN ('message','text_file') AND CAST(data->>'capturedAt' AS INTEGER) > $2", [scope.id, now - this.passiveCaps.floodWindowMs], z.object({ count: z.coerce.number().int() }))).count;
      if (recent >= this.passiveCaps.floodMaxCaptures) {
        // The updates row still records this attempt, so a retried update is a duplicate.
        await this.noteCaptureBound(db, scope, now, "passive_flood_skipped", { windowMs: this.passiveCaps.floodWindowMs, maxCaptures: this.passiveCaps.floodMaxCaptures });
        return { kind: "ignored", message: "Passive capture skipped: flood cap reached." };
      }
    }
    const name = displayName(update.userName ?? "");
    const source: Source = { id: uuid(), scopeId: scope.id, text: update.text, revision: 1, messageId: update.messageId, capturedAt: now, kind: "message", authorId: update.userId, ...(name ? { authorName: name } : {}) };
    await db.query("INSERT INTO sources(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4)", [scope.workspaceId, scope.id, source.id, JSON.stringify(source)]);
    if (update.file) {
      const file: Source = { ...source, id: uuid(), text: update.file.text, kind: "text_file" };
      await db.query("INSERT INTO sources(workspace_id,scope_id,id,data) VALUES($1,$2,$3,$4)", [scope.workspaceId, scope.id, file.id, JSON.stringify(file)]);
    }
    let receipt: Receipt = { kind: "ignored" };
    if (match) {
      const name = match[1];
      const argument = match[2]?.trim() ?? "";
      const reference = argument || linked;
      if (name === "stop" || name === "resume" || name === "cancel") {
        if (!reference) receipt = { kind: "denied", message: "Reply to a task or provide one task ID." };
        else receipt = await this.commandIn(db, scope, { scopeId: scope.id, userId: update.userId, key: `telegram:${update.botId}:${update.updateId}`, command: { kind: name, taskId: reference } });
      } else if (name === "status") {
        const task = reference ? (await records(db, "tasks", taskSchema, "scope_id=$1 AND id=$2", [scope.id, reference]))[0] : null;
        receipt = task ? { kind: "accepted", taskId: task.id } : { kind: "denied", message: "Reply to a task or provide one task ID." };
        if (task) await notice(db, scope, task, `Current state: ${task.state.replaceAll("_", " ")}.${task.reason ? ` ${task.reason}` : ""}`, this.now());
      } else if (name === "remember" && argument) receipt = await this.commandIn(db, scope, { scopeId: scope.id, userId: update.userId, key: `telegram:${update.botId}:${update.updateId}`, command: { kind: "remember", content: argument, evidenceIds: [source.id], candidate: false } });
      else if (name === "memory" || name === "scheduled" || name === "routines") {
        const text = name === "memory" ? await this.noteList(db, scope) : await this.routineList(db, scope);
        await this.directReply(db, scope, update, text);
        receipt = { kind: "accepted" };
      } else if (name === "settings" || name === "configure") {
        await notice(db, scope, null, "Open Configure to see this group's tools, access, and memory. Group managers can change connections.", this.now(), [], "settings");
        receipt = { kind: "accepted" };
      } else if (name === "help" || name === "start") { await notice(db, scope, null, "Mention me with a question or task. Reply to one of my messages to keep working together. Ask me to remember things or to do something on a schedule. /memory lists this group's notes and /scheduled lists scheduled work. Use /settings for tools and access. Reply with /stop, /resume, or /status to control or inspect that work.", this.now()); receipt = { kind: "accepted" }; }
      else receipt = { kind: "denied", message: "Command unavailable or missing argument." };
    } else if (greeting) {
      await this.directReply(db, scope, update, greeting);
      receipt = { kind: "accepted" };
    } else if (linked || addressed) {
      const command: Command = linked ? { kind: "steer", taskId: linked, text: update.text || "Use the attached text as task context." } : { kind: "start", instruction: update.text || "Inspect the attached text.", topicId: update.topicId };
      receipt = await this.commandIn(db, scope, { scopeId: scope.id, userId: update.userId, key: `telegram:${update.botId}:${update.updateId}`, command });
      // Set here rather than on the command, so only Telegram intake can point a task at a source.
      if (command.kind === "start" && update.replyTo !== null && receipt.taskId) await save(db, "tasks", { ...await taskRecord(db, scope.id, receipt.taskId), replyToSourceId: reply?.source_id ?? null });
    }
    await db.query("INSERT INTO messages(workspace_id,scope_id,chat_id,message_id,task_id,source_id) VALUES($1,$2,$3,$4,$5,$6)", [scope.workspaceId, scope.id, update.chatId, update.messageId, receipt.taskId ?? null, source.id]);
    await this.prunePassiveSources(db, scope, now);
    return receipt;
  }
  // An answer that needs no model call, in the topic it was asked in.
  private async directReply(db: Db, scope: Scope, update: Extract<NormalizedUpdate, { kind: "message" }>, text: string): Promise<void> {
    const delivery: Delivery = { id: uuid(), scopeId: scope.id, taskId: null, chatId: scope.chatId, topicId: update.topicId, replyTo: update.messageId, text, buttons: [], messageId: null };
    await queue(db, scope, null, "delivery", delivery.id, delivery, this.now());
  }
  private async noteList(db: Db, scope: Scope): Promise<string> {
    const notes = await records(db, "memories", memorySchema, "scope_id=$1 AND data->>'state' IN ('active','candidate') ORDER BY rowid", [scope.id]);
    if (!notes.length) return "I have no notes for this group yet.";
    return ["Notes for this group:", ...notes.map((note, index) => `${index + 1}. ${preview(note.content)}${note.state === "candidate" ? " (waiting for a manager)" : ""}`), "", "Mention me to correct or forget one."].join("\n");
  }
  private async liveRoutines(db: Db, scope: Scope): Promise<Routine[]> {
    return records(db, "routines", routineSchema, "scope_id=$1 AND data->>'state'<>'revoked' ORDER BY rowid", [scope.id]);
  }
  private async routineList(db: Db, scope: Scope): Promise<string> {
    const routines = await this.liveRoutines(db, scope);
    if (!routines.length) return "Nothing is scheduled in this group.";
    return ["Scheduled in this group:", ...routines.map((routine, index) => `${index + 1}. ${preview(routine.instruction)}\n   ${scheduleWords(routine)}. ${routine.state === "active" ? `Next: ${runTime(routine.nextAt, routine.timezone)}` : "Paused"}.`), "", "Mention me to add, change, pause or delete one."].join("\n");
  }
  // Retention trims the oldest passive messages when a scope stores more than its cap.
  // Ineligible rows stay: sources a task owns or a message row links to a task, evidence of a
  // stored memory, and sources pinned by a live reservation. Each pruned message takes its
  // text-file sibling with it, so no orphan file row survives. The sweep is bounded per call.
  async prunePassiveSources(db: Db, scope: Scope, now: number): Promise<void> {
    const stored = first(await rows(db, "SELECT count(*) AS count FROM sources WHERE workspace_id=$workspace AND scope_id=$1 AND data->>'kind' IN ('message','text_file') AND NOT deleted", [scope.id], z.object({ count: z.coerce.number().int() }))).count;
    if (stored <= this.passiveCaps.sourceLimit) return;
    const overage = Math.min(passivePruneBatchSize, stored - this.passiveCaps.sourceLimit);
    const candidates = await rows(db, `SELECT s.id AS id FROM sources s
      WHERE s.workspace_id=$workspace AND s.scope_id=$1 AND NOT s.deleted AND s.data->>'kind'='message' AND s.task_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.workspace_id=s.workspace_id AND m.scope_id=s.scope_id AND m.source_id=s.id AND m.task_id IS NOT NULL)
        AND s.id NOT IN (SELECT t.data->>'replyToSourceId' FROM tasks t WHERE t.workspace_id=$workspace AND t.scope_id=$1 AND t.data->>'replyToSourceId' IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM memories memory WHERE memory.workspace_id=s.workspace_id AND memory.scope_id=s.scope_id AND EXISTS (SELECT 1 FROM json_each(memory.data->'evidenceIds') WHERE json_each.value=s.id))
        AND NOT EXISTS (SELECT 1 FROM reservations reservation WHERE reservation.workspace_id=s.workspace_id AND reservation.scope_id=s.scope_id AND reservation.settled=0 AND reservation.expired=0 AND EXISTS (SELECT 1 FROM json_each(reservation.sources) WHERE json_extract(json_each.value,'$.id')=s.id))
      ORDER BY CAST(s.data->>'capturedAt' AS INTEGER),s.id LIMIT $2`, [scope.id, overage], z.object({ id: z.string() }));
    if (!candidates.length) return;
    const prunedIds = candidates.map(candidate => candidate.id);
    const siblings = await rows(db, `SELECT DISTINCT f.id AS id FROM sources f
      WHERE f.workspace_id=$workspace AND f.scope_id=$1 AND f.data->>'kind'='text_file'
        AND EXISTS (SELECT 1 FROM sources s WHERE s.workspace_id=f.workspace_id AND s.scope_id=f.scope_id AND s.data->>'kind'='message'
          AND s.data->>'messageId'=f.data->>'messageId' AND s.data->>'capturedAt'=f.data->>'capturedAt' AND s.id IN (SELECT value FROM json_each($2)))`, [scope.id, JSON.stringify(prunedIds)], z.object({ id: z.string() }));
    const doomed = JSON.stringify([...prunedIds, ...siblings.map(sibling => sibling.id)]);
    await db.query("DELETE FROM messages WHERE workspace_id=$workspace AND scope_id=$1 AND source_id IN (SELECT value FROM json_each($2))", [scope.id, doomed]);
    await db.query("DELETE FROM sources WHERE workspace_id=$workspace AND scope_id=$1 AND id IN (SELECT value FROM json_each($2))", [scope.id, doomed]);
    await this.noteCaptureBound(db, scope, now, "passive_sources_pruned", { pruned: prunedIds.length });
  }
  // Retention prunes and flood skips are disclosed once per flood window per scope. The same
  // timestamp throttles both the event log and scope writes, and later task results read it
  // to state that capture was bounded.
  async noteCaptureBound(db: Db, scope: Scope, now: number, kind: "passive_sources_pruned" | "passive_flood_skipped", detail: z.infer<typeof eventSchema>["detail"]): Promise<void> {
    if (scope.captureBoundedAt != null && now - scope.captureBoundedAt < this.passiveCaps.floodWindowMs) return;
    await event(db, scope, null, null, kind, detail, now);
    await save(db, "scopes", { ...scope, captureBoundedAt: now });
  }
  async effectAllowed(db: Db, scope: Scope, task: Task, effect: Effect): Promise<boolean> {
    if (!scope.active || !liveStates.has(task.state) || task.revision !== effect.taskRevision || scope.policyRevision !== effect.policyRevision) return false;
    if (!await this.requesterAllowed(db, scope, task)) return false;
    return this.effectResourceAllowed(db, scope, effect);
  }
  async effectResourceAllowed(db: Db, scope: Scope, effect: Effect): Promise<boolean> {
    const grants = await records(db, "grants", grantSchema, "scope_id=$1", [scope.id]);
    const grant = grantForCall(grants, effect.call);
    return !!grant && grant.revision === effect.grantRevision && grant.connectionId === effect.connectionId && grant.connectionVersion === effect.connectionVersion;
  }
  async requesterAllowed(db: Db, scope: Scope, task: Task): Promise<boolean> {
    if (task.requesterId.startsWith("routine:")) {
      const routine = (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, task.requesterId.slice(8)]))[0];
      return routine?.state === "active";
    }
    return Boolean(await roleFor(db, scope.id, task.requesterId)) && (scope.kind !== "dm" || scope.ownerId === task.requesterId);
  }
  // Every stop that needs a person settles the progress message, records why, then says so.
  async halt(db: Db, scope: Scope, task: Task, kind: string, detail: AuditEvent["detail"], message: string): Promise<void> {
    const routineId = routineOf(task);
    // A scheduled run waits for nobody. It ends here and the next occurrence is the retry.
    if (routineId && (task.state === "failed" || task.state === "blocked")) {
      await save(db, "tasks", { ...task, state: "failed" });
      await event(db, scope, task.id, null, kind, detail, this.now());
      await this.routineFailed(db, scope, routineId, task.reason ?? "The run failed.", true);
      return;
    }
    await save(db, "tasks", task);
    await progress(db, scope, task, settledProgress(task), this.now());
    await event(db, scope, task.id, null, kind, detail, this.now());
    await notice(db, scope, task, message, this.now());
  }
  // Counts a failed run. The third in a row pauses the routine and says how to resume, once.
  private async routineFailed(db: Db, scope: Scope, routineId: string, reason: string, report: boolean): Promise<boolean> {
    const routine = (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, routineId]))[0];
    if (!routine) return false;
    const failures = (routine.failures ?? 0) + 1;
    const pause = routine.state === "active" && failures >= routineFailureLimit;
    await save(db, "routines", { ...routine, failures, state: pause ? "paused" : routine.state });
    const name = preview(routine.instruction, 80);
    if (pause) {
      await event(db, scope, null, null, "routine_paused_after_failures", { routineId, failures }, this.now());
      await notice(db, scope, null, `I paused the routine "${name}" after ${failures} failed runs in a row.\nLast error: ${reason}\nTo resume it, mention me and say: resume the routine "${name}".`, this.now());
    } else if (report) await notice(db, scope, null, `The scheduled run of "${name}" failed. ${reason}`, this.now());
    return pause;
  }
  async advance(db: Db, scope: Scope, original: Task): Promise<void> {
    const task = await taskRecord(db, scope.id, original.id);
    const complete = await this.completeToolResults(db, scope, task);
    if (complete && (liveStates.has(task.state) || (task.state === "blocked" && task.reason === "External outcome unknown. Reconciliation required." && scope.active && await this.requesterAllowed(db, scope, task)))) {
      if (task.state === "blocked") {
        const admission = await this.admissionReason(db, 1);
        if (admission) {
          const blocked: Task = { ...task, reason: `${admission} Resume after capacity becomes available.` };
          await this.halt(db, scope, blocked, "recovery_admission_blocked", { reason: admission, completedEffectsRetained: true }, `I can’t continue yet. ${blocked.reason}`);
          return;
        }
      }
      const updated: Task = { ...task, state: "queued", reason: null };
      await save(db, "tasks", updated);
      await queue(db, scope, task.id, "model", task.id, {}, this.now());
    } else if (task.state === "stopping") {
      const unresolved = await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state' IN ('dispatching','unknown')", [task.id]);
      const model = await rows(db, "SELECT id FROM jobs WHERE workspace_id=$workspace AND task_id=$1 AND kind='model' AND state='leased' AND expires_at>$2", [task.id, this.now()], z.object({ id: z.string() }));
      if (!unresolved.length && !model.length) { const paused: Task = { ...task, state: "paused", reason: null }; await save(db, "tasks", paused); await event(db, scope, task.id, null, "stop_settled", {}, this.now()); await notice(db, scope, paused, "I’ve stopped. Completed actions are retained.", this.now()); }
    }
  }
  // Manager approval is gone. A write still waiting on it is denied once and never runs.
  async settleLegacyApprovals(): Promise<void> {
    const waiting = await this.connection.discover("SELECT a.workspace_id AS workspace_id,a.scope_id AS scope_id,a.id AS id FROM approvals a JOIN effects e ON e.workspace_id=a.workspace_id AND e.id=a.effect_id WHERE ($1 IS NULL OR a.workspace_id IN (SELECT value FROM json_each($1))) AND a.data->>'state' IN ('pending','approved') AND e.data->>'state' IN ('waiting_for_approval','ready')", [this.options.workspaceIds ?? null], locationSchema.extend({ id: z.string() }));
    for (const location of waiting) {
      await this.scopeTransaction(location.scope_id, async (db, scope) => {
        const approval = first(await records(db, "approvals", legacyApprovalSchema, "id=$1", [location.id]));
        const effect = first(await records(db, "effects", effectSchema, "id=$1", [approval.effectId]));
        if (effect.state !== "waiting_for_approval" && effect.state !== "ready") return;
        const task = await taskRecord(db, scope.id, effect.taskId);
        await save(db, "approvals", { ...approval, state: "invalidated" });
        await this.denyEffect(db, effect, "Manager approval was removed before this action ran. Nothing was created.");
        await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND kind='effect' AND entity_id=$1", [effect.id]);
        // Retire an unsent preview so its dead buttons never reach the chat.
        await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND task_id=$1 AND kind='delivery' AND state<>'done' AND data->>'buttons' LIKE '%\"approve:%'", [task.id]);
        await this.completeToolResults(db, scope, task);
        const detail = { effectId: effect.id };
        // A second waiting write finds the task paused, so the group hears this once.
        if (!liveStates.has(task.state)) { await event(db, scope, task.id, null, "legacy_approval_settled", detail, this.now()); return; }
        const paused: Task = { ...task, state: "paused", reason: "Approval buttons were removed. Reply to ask again." };
        await this.halt(db, scope, paused, "legacy_approval_settled", detail, "Manager approval is no longer used, so I didn't create the GitHub issue that was waiting. Reply to this message to ask again.");
      });
    }
  }
  // L20: a job set to held stays held forever. Every hold reason is transient in the sense
  // that claim() re-validates it on every attempt (scope active, requester allowed, tool
  // results complete, budget available), so promoting a held job back to ready is safe: if
  // the condition still holds, claim() simply re-holds it and the attempt counter grows.
  // Without this sweep a temporary denial (a scope paused for an afternoon, a workspace that
  // hit the pending-job cap, an unknown effect awaiting reconciliation) permanently strands
  // the job, and the user is never told.
  //
  // Two guards keep the release bounded. Available capacity is tracked per workspace, so
  // releasing cannot push any workspace past the pending-job limit queue() enforces. And
  // the sweep runs for delivery claims as well, which never call materializeRoutines.
  async releaseHeldJobs(): Promise<void> {
    // Gated: with several worker loops, these statements must not land inside another transaction.
    await this.isolated(async () => {
      const counts = await this.connection.discover("SELECT workspace_id, count(*) AS count FROM jobs WHERE ($1 IS NULL OR workspace_id IN (SELECT value FROM json_each($1))) AND state IN ('ready','leased') GROUP BY workspace_id", [this.options.workspaceIds ?? null], z.object({ workspace_id: z.string(), count: z.coerce.number().int() }));
      const availableCapacity = new Map<string, number>();
      for (const row of counts) {
        availableCapacity.set(row.workspace_id, Math.max(0, pendingJobLimitPerWorkspace - row.count));
      }
      const candidates = await this.connection.discover("SELECT j.workspace_id AS workspace_id,j.id AS id,j.attempts AS attempts,j.task_id AS task_id FROM jobs j WHERE ($1 IS NULL OR j.workspace_id IN (SELECT value FROM json_each($1))) AND j.state='held' AND j.ready_at<=$3 ORDER BY j.attempts,j.ready_at LIMIT $2", [this.options.workspaceIds ?? null, heldReleaseBatchSize, this.now()], z.object({ workspace_id: z.string(), id: z.string(), attempts: z.number(), task_id: z.string().nullable() }));
      for (const candidate of candidates) {
        const remaining = availableCapacity.get(candidate.workspace_id) ?? pendingJobLimitPerWorkspace;
        if (remaining <= 0) continue;
        availableCapacity.set(candidate.workspace_id, remaining - 1);
        const backoff = heldReleaseBackoffMs[Math.min(candidate.attempts, heldReleaseBackoffMs.length - 1)] ?? 0;
        const releasedAt = this.now() + backoff;
        // ready_at carries the next eligible instant, so the backoff needs no extra column.
        await this.connection.query("UPDATE jobs SET state='ready',ready_at=$3,token=NULL,worker_id=NULL,expires_at=NULL WHERE workspace_id=$workspace AND id=$1 AND state='held'", [candidate.id, this.now(), releasedAt], candidate.workspace_id);
      }
    });
  }
  async materializeRoutines(): Promise<void> {
    await this.releaseHeldJobs();
    const result = await this.connection.discover("SELECT workspace_id,scope_id,id FROM routines WHERE ($2 IS NULL OR workspace_id IN (SELECT value FROM json_each($2))) AND data->>'state'='active' AND data->>'nextAt'<=$1 LIMIT 20", [this.now(), this.options.workspaceIds ?? null], locationSchema.extend({ id: z.string() }));
    for (const location of result) {
      await this.scopeTransaction(location.scope_id, async (db, scope) => {
        const routine = (await records(db, "routines", routineSchema, "id=$1", [location.id]))[0];
        if (!routine || routine.state !== "active" || routine.nextAt > this.now()) return;
        if (!scope.active) { await save(db, "routines", { ...routine, state: "paused" }); return; }
        const walk = walkWallClockOccurrence(routine, this.now());
        if (walk.truncated) {
          await save(db, "routines", { ...routine, nextAt: walk.nextAt });
          await event(db, scope, null, null, "routine_backlog_skipped", { routineId: routine.id, resumedAt: walk.nextAt }, this.now());
          return;
        }
        const occurrence = walk.occurrence;
        const existing = await rows(db, "SELECT task_id FROM occurrences WHERE workspace_id=$workspace AND routine_id=$1 AND at=$2", [routine.id, occurrence], z.object({ task_id: z.string() }));
        if (!existing.length) {
          const admission = await this.admissionReason(db, 2);
          if (admission) await event(db, scope, null, null, "routine_capacity_skipped", { routineId: routine.id, occurrence, reason: admission }, this.now());
          else {
            const task = await this.createTask(db, scope, `routine:${routine.id}`, routine.instruction, null, routine.budgetMicros);
            await db.query("INSERT INTO occurrences(workspace_id,scope_id,routine_id,at,task_id) VALUES($1,$2,$3,$4,$5)", [scope.workspaceId, scope.id, routine.id, occurrence, task.id]);
            await event(db, scope, task.id, null, "routine_occurrence", { routineId: routine.id, occurrence, basis: "wall_clock" }, this.now());
          }
        }
        // Shared routines outlive their creator and never use that person's access. Say so once.
        const orphaned = !routine.creatorLeftNoted && !await roleFor(db, scope.id, routine.createdBy);
        if (orphaned) await notice(db, scope, null, `The person who set up the routine "${preview(routine.instruction, 80)}" has left. It keeps running as this group's routine, with the group's access only. Mention me to pause or delete it.`, this.now());
        await save(db, "routines", { ...routine, nextAt: walk.nextAt, ...(orphaned ? { creatorLeftNoted: true } : {}) });
      });
    }
  }
  async modelContext(db: Db, scope: Scope, task: Task): Promise<ModelInput> {
    const scopes = await records(db, "scopes", scopeSchema, "workspace_id=$1", [scope.workspaceId]);
    const memoryScopes = scopes.filter(candidate => candidate.active && (candidate.id === scope.id || (candidate.workspacePublic && candidate.kind !== "dm"))).map(candidate => candidate.id);
    // What the task owns or is linked to, then the replied-to message with its attached file.
    const linked = await rows(db, `SELECT s.id AS id FROM sources s WHERE s.workspace_id=$workspace AND s.scope_id=$1 AND NOT s.deleted AND (
      s.task_id=$2 OR EXISTS(
        SELECT 1 FROM messages m JOIN sources linked ON linked.id=m.source_id AND linked.workspace_id=m.workspace_id
        WHERE m.workspace_id=$workspace AND m.scope_id=$1 AND m.task_id=$2 AND (
          m.source_id=s.id OR (s.data->>'kind'='text_file' AND s.data->>'messageId'=linked.data->>'messageId' AND s.data->>'capturedAt'=linked.data->>'capturedAt')
        )
      ))`, [scope.id, task.id], z.object({ id: z.string() }));
    const replied = await rows(db, `SELECT s.id AS id FROM sources s JOIN sources target ON target.workspace_id=s.workspace_id AND target.scope_id=s.scope_id AND target.id=$2 AND NOT target.deleted
      WHERE s.workspace_id=$workspace AND s.scope_id=$1 AND NOT s.deleted AND (
        s.id=target.id OR (s.data->>'kind'='text_file' AND s.data->>'messageId'=target.data->>'messageId' AND s.data->>'capturedAt'=target.data->>'capturedAt')
      )`, [scope.id, task.replyToSourceId ?? null], z.object({ id: z.string() }));
    const linkedSourceIds = linked.map(row => row.id);
    const replyTargetIds = replied.map(row => row.id);
    const ownSources = await records(db, "sources", sourceSchema, `scope_id=$1 AND NOT deleted AND id IN (
      SELECT s.id FROM sources s WHERE s.workspace_id=$workspace AND s.scope_id=$1 AND NOT s.deleted
      ORDER BY
        (s.id=COALESCE((SELECT m.source_id FROM messages m JOIN sources initial ON initial.id=m.source_id AND initial.workspace_id=m.workspace_id
          WHERE m.workspace_id=$workspace AND m.scope_id=$1 AND m.task_id=$2 AND NOT initial.deleted
          ORDER BY initial.data->>'capturedAt',m.message_id,m.source_id LIMIT 1),'')) DESC,
        (s.id IN (SELECT value FROM json_each($4))) DESC,
        (s.id IN (SELECT value FROM json_each($5))) DESC,
        s.data->>'capturedAt' DESC,s.id DESC LIMIT $3
      ) ORDER BY data->>'capturedAt',id`, [scope.id, task.id, scopeSourceWindowLimit, JSON.stringify(replyTargetIds), JSON.stringify(linkedSourceIds)]);
    const memoryCandidates = await records(db, "memories", memorySchema, "scope_id IN (SELECT value FROM json_each($1)) AND data->>'state'='active' ORDER BY rowid", [memoryScopes]);
    const evidenceIds = [...new Set(memoryCandidates.flatMap(memory => memory.evidenceIds))];
    const evidence = await records(db, "sources", sourceSchema, "scope_id IN (SELECT value FROM json_each($1)) AND id IN (SELECT value FROM json_each($2)) AND NOT deleted", [memoryScopes, evidenceIds]);
    const memories = memoryCandidates.filter(memory => memory.evidenceIds.every(id => evidence.some(source => source.id === id && source.scopeId === memory.scopeId)));
    const memoryEvidenceIds = new Set(memories.flatMap(memory => memory.evidenceIds));
    const selectedSourceIds = new Set(ownSources.map(source => source.id));
    const sources = [...ownSources, ...evidence.filter(source => !selectedSourceIds.has(source.id) && memoryEvidenceIds.has(source.id)).map(source => ({ ...(source.scopeId === scope.id ? source : { ...source, authorId: undefined, authorName: undefined }), text: source.scopeId === scope.id ? "Evidence reference for an active curated fact. Original source content is outside the selected source window." : "Evidence reference for an explicitly shared curated fact. Original source content remains restricted to its source scope." }))];
    const grants = await records(db, "grants", grantSchema, "scope_id=$1 AND data->>'active'=1", [scope.id]);
    // The internal tools come first and are always present, which keeps the prefix stable.
    const tools: ToolName[] = ["memory", "schedule"];
    if (grants.some(grant => grant.kind !== "notion_scope" && grant.read)) tools.push(...githubReadTools);
    if (grants.some(grant => grant.kind !== "notion_scope" && grant.write)) tools.push("github_create_issue");
    if (grants.some(grant => grant.kind === "notion_scope" && grant.read)) tools.push("notion_search", "notion_read_page");
    const requesterName = await authorName(db, scope.id, task.requesterId);
    const repositories = (access: "read" | "write") => grants.flatMap(grant => grant.kind !== "notion_scope" && grant[access] ? [grant.repository] : []).sort();
    const routine = await routineFor(db, task);
    return {
      task, history: await history(db, task.id), sources, memories, collectedSince: scope.collectedSince,
      now: this.now(), timezone: scope.timezone, captureBounded: scope.captureBoundedAt != null, linkedSourceIds,
      ...(requesterName ? { requesterName } : {}), ...(scope.kind === "dm" && scope.ownerId ? { privateTo: scope.ownerId } : {}), ...(task.replyToSourceId === undefined ? {} : { replyTargetIds }),
      tools, maxOutputTokens: this.options.maxOutputTokens,
      repositories: { read: repositories("read"), write: repositories("write") },
      ...(routine ? { scheduledRun: { onlyWhenChanged: routine.onlyWhenChanged ?? false, ...(routine.lastResult ? { previousResult: routine.lastResult } : {}) } } : {}),
    };
  }
  // Current authority for a claim candidate, checked immediately before the lease so a
  // removed requester cannot dispatch. A verifier rejection is a
  // block: execution must not fall back to the persisted role when a check could not run.
  // `unverified` marks a check that got no answer, so an effect can wait instead of being denied.
  // Telegram scopes are verified against the chat; workspace membership stays authoritative
  // in the database. Verdicts are returned instead of thrown so each lease path decides
  // explicitly.
  private async currentAuthority(candidate: { workspace_id: string; scope_id: string; task_id: string | null; entity_id: string; kind: Job["kind"] }): Promise<AuthorityChecks> {
    const authority = this.authority;
    if (!authority) return { botValid: true, requesterValid: true, unverified: false };
    const scopes = await this.connection.discover("SELECT data FROM scopes WHERE workspace_id=$1 AND id=$2", [candidate.workspace_id, candidate.scope_id], z.object({ data: scopeSchema }));
    const scope = scopes[0]?.data;
    if (!scope) return { botValid: false, requesterValid: false, unverified: false };
    let unverified = false;
    const confirmed = async (check: () => Promise<void>, failure: string) => {
      try { await check(); return true; }
      catch (error) { console.error(failure, error); unverified = !(error instanceof AuthorityDenied); return false; }
    };
    // An external action needs a live answer. Model turns and deliveries may use a recent role.
    const memberConfirmed = (userId: string) => confirmed(() => authority.refresh(scope, userId, { allowStale: candidate.kind !== "effect" }), "Membership check failed before a job lease.");
    const botValid = scope.kind !== "group" || await confirmed(() => authority.botAdmin(scope.chatId), "Bot administrator check failed before a job lease.");
    if (!botValid) return { botValid, requesterValid: false, unverified };
    if (scope.kind !== "group" && scope.kind !== "dm") return { botValid, requesterValid: true, unverified };
    let requesterValid = true;
    if (candidate.task_id) {
      const taskRows = await this.connection.discover("SELECT data FROM tasks WHERE workspace_id=$1 AND id=$2", [candidate.workspace_id, candidate.task_id], z.object({ data: taskSchema }));
      const task = taskRows[0]?.data;
      if (task && !task.requesterId.startsWith("routine:")) requesterValid = await memberConfirmed(task.requesterId);
    }
    if (!requesterValid) return { botValid, requesterValid, unverified };
    // An internal change acts for whoever asked for it, so that person is checked live too.
    if (candidate.kind === "effect") {
      const effectRows = await this.connection.discover("SELECT data FROM effects WHERE workspace_id=$1 AND id=$2", [candidate.workspace_id, candidate.entity_id], z.object({ data: effectSchema }));
      const actor = effectRows[0]?.data.actor?.userId;
      if (actor && !await memberConfirmed(actor)) return { botValid, requesterValid: false, unverified };
    }
    return { botValid, requesterValid, unverified };
  }
  async claim(workerId: string, kind?: JobQueue): Promise<Job | null> {
    // Held jobs are not claim candidates, so a worker that only polls one kind still has to
    // run the release sweep or jobs of that kind never come back. materializeRoutines()
    // already sweeps on the non-delivery path and from the scheduler loop; delivery claims
    // need it explicitly.
    if (kind === "delivery") await this.releaseHeldJobs();
    else await this.materializeRoutines();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const candidates = await this.connection.discover("SELECT workspace_id,scope_id,id,kind,task_id,entity_id FROM jobs WHERE ($2 IS NULL OR workspace_id IN (SELECT value FROM json_each($2))) AND ($3 IS NULL OR kind=$3) AND ((state='ready' AND ready_at<=$1) OR (state='leased' AND expires_at<=$1)) ORDER BY CASE kind WHEN 'effect' THEN 0 WHEN 'delivery' THEN 1 ELSE 2 END,ready_at LIMIT 1", [this.now(), this.options.workspaceIds ?? null, kind ?? null], locationSchema.extend({ id: z.string(), kind: z.enum(["model", "effect", "delivery"]), task_id: z.string().nullable(), entity_id: z.string() }));
      const location = candidates[0];
      if (!location) return null;
      const checks = await this.currentAuthority(location);
      const token = uuid();
      const job = await this.isolated(async (): Promise<Job | null> => {
        const db = this.connection.context(location.workspace_id);
        const scope = first(await records(db, "scopes", scopeSchema, "id=$1", [location.scope_id]));
        // The guard makes the lease a compare-and-swap. D1 has no interactive transaction to
        // hold a write lock across statements, so without it two isolates can lease the same
        // job and both run it. The guard repeats the candidate predicate exactly, including
        // ready_at: another isolate may defer a selected ready job between the candidate read
        // and this UPDATE, and a state-only guard would still lease the deferred job.
        const leased = await rows(db, "UPDATE jobs SET state='leased',token=$2,worker_id=$3,expires_at=$4,attempts=attempts+1 WHERE workspace_id=$workspace AND id=$1 AND ((state='ready' AND ready_at<=$5) OR (state='leased' AND expires_at<=$5)) RETURNING *", [location.id, token, workerId, this.now() + this.options.leaseMs, this.now()], jobRowSchema);
        const row = leased[0];
        if (!row || row.token !== token) return null;
        const lease = { id: row.id, token, workerId, expiresAt: row.expires_at ?? this.now() + this.options.leaseMs };
        const task = row.task_id ? await taskRecord(db, scope.id, row.task_id) : null;
        const leasedJob: LeasedJob = { db, scope, row, lease, checks };
        if (row.kind === "delivery") return this.leaseDelivery(leasedJob, task);
        if (!task) throw new Error("Job task unavailable");
        return row.kind === "effect" ? this.leaseEffect(leasedJob, task) : this.leaseModel(leasedJob, task);
      });
      if (job) return job;
    }
    return null;
  }
  private async leaseDelivery({ db, scope, row, lease, checks }: LeasedJob, task: Task | null): Promise<Job | null> {
    const delivery = deliverySchema.parse(row.data);
    if (!scope.active || !checks.botValid || !checks.requesterValid || (task && !await this.requesterAllowed(db, scope, task))) {
      await holdJob(db, row.id, this.now() + authorityHoldBackoffMs);
      await event(db, scope, task?.id ?? null, null, "delivery_held", { reason: checks.botValid ? "Current destination or requester access unavailable." : "Bot administrator access unavailable." }, this.now());
      return null;
    }
    if (delivery.purpose === "progress" && task && task.state !== "queued" && task.state !== "running") {
      if (delivery.messageId === null) {
        await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1", [row.id]);
        return null;
      }
      delivery.buttons = []; delivery.text = settledProgress(task);
    }
    const incoming = task ? (await rows(db, "SELECT message_id FROM messages WHERE workspace_id=$workspace AND scope_id=$1 AND chat_id=$2 AND task_id=$3 AND source_id IS NOT NULL ORDER BY message_id DESC LIMIT 1", [scope.id, scope.chatId, task.id], z.object({ message_id: z.number().int() })))[0] : undefined;
    return { kind: "delivery", lease, delivery: { ...delivery, chatId: scope.chatId, ...(delivery.replyTo === undefined && incoming ? { replyTo: incoming.message_id } : {}) } };
  }
  private async leaseEffect({ db, scope, row, lease, checks }: LeasedJob, task: Task): Promise<Job | null> {
    let effect = first(await records(db, "effects", effectSchema, "id=$1", [row.entity_id]));
    if (isInternalCall(effect.call)) return this.runInternal({ db, scope, row, lease, checks }, task, effect, effect.call);
    if (effect.state === "dispatching" || effect.state === "unknown") {
      effect = { ...effect, state: "unknown", reason: "External outcome is unknown; reconcile before retry." };
      await save(db, "effects", effect);
      return { kind: "effect", lease, effect, reconcile: true };
    }
    let allowed = effect.state === "ready" && await this.effectAllowed(db, scope, task, effect);
    // A write runs only with an allow verdict for exactly these bytes.
    if (effect.call.name === "github_create_issue") allowed &&= effect.check?.verdict === "allow" && effect.check.hash === effect.hash && digest(effect.call) === effect.hash;
    // Everything stored still permits this effect and only the live check got no answer.
    // Hold it: the retry repeats every check.
    if (allowed && checks.unverified) {
      await holdJob(db, row.id, this.now() + authorityHoldBackoffMs);
      await event(db, scope, task.id, null, "effect_held", { effectId: effect.id, reason: "Current Telegram access could not be verified." }, this.now());
      return null;
    }
    allowed &&= checks.botValid && checks.requesterValid;
    if (!allowed) {
      const reason = checks.botValid ? "Current authorization denies dispatch." : "Bot administrator access unavailable.";
      await save(db, "effects", { ...effect, state: effect.state === "succeeded" ? "succeeded" : "denied", result: effect.result ?? reason, reason });
      await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1", [row.id]);
      await this.advance(db, scope, task);
      return null;
    }
    const dispatched: Effect = { ...effect, state: "dispatching", reason: null };
    await save(db, "effects", dispatched);
    await db.query("INSERT INTO dispatches(workspace_id,scope_id,task_id,effect_id,token) VALUES($1,$2,$3,$4,$5)", [scope.workspaceId, scope.id, task.id, effect.id, lease.token]);
    await event(db, scope, task.id, null, "effect_dispatched", { effectId: effect.id, hash: effect.hash }, this.now());
    return { kind: "effect", lease, effect: dispatched, reconcile: false };
  }
  // An internal call runs inside the claim transaction, so the change, its effect and the
  // finished job commit together and a crash leaves either all of them or none.
  private async runInternal({ db, scope, row, checks }: LeasedJob, task: Task, effect: Effect, call: InternalCall): Promise<null> {
    if (effect.state === "ready") {
      const current = scope.active && liveStates.has(task.state) && task.revision === effect.taskRevision && scope.policyRevision === effect.policyRevision && await this.requesterAllowed(db, scope, task);
      if (current && checks.unverified) {
        await holdJob(db, row.id, this.now() + authorityHoldBackoffMs);
        await event(db, scope, task.id, null, "effect_held", { effectId: effect.id, reason: "Current Telegram access could not be verified." }, this.now());
        return null;
      }
      const outcome = current && checks.botValid && checks.requesterValid ? await this.internalOutcome(db, scope, task, effect, call) : refused("Current authorization denies this action.");
      await save(db, "effects", { ...effect, state: outcome.ok ? "succeeded" : "denied", result: outcome.content, reason: outcome.ok ? null : outcome.content });
      await event(db, scope, task.id, effect.actor?.userId ?? null, outcome.ok ? "effect_succeeded" : "effect_denied", { effectId: effect.id, operation: `${call.name}.${call.input.action}` }, this.now());
    }
    await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1", [row.id]);
    await this.advance(db, scope, task);
    return null;
  }
  private async internalOutcome(db: Db, scope: Scope, task: Task, effect: Effect, call: InternalCall): Promise<ToolOutcome> {
    if (call.name === "memory" && call.input.action === "list") {
      const notes = await records(db, "memories", memorySchema, "scope_id=$1 AND data->>'state'='active' ORDER BY rowid", [scope.id]);
      return succeeded({ notes: notes.map(note => ({ memoryId: note.id, content: note.content })) });
    }
    if (call.name === "schedule" && call.input.action === "list") return succeeded({ routines: (await this.liveRoutines(db, scope)).map(routine => this.routineSummary(routine)) });
    if (call.name === "schedule" && call.input.action === "nothing_new") return this.finishQuietly(db, scope, task);
    // Everything below changes something, so it needs a person's request.
    if (routineOf(task)) return refused("A scheduled run cannot change notes or routines.");
    const actor = effect.actor;
    if (!actor || !await this.evidenceAvailable(db, scope, [actor.sourceId])) return refused("No message in this chat asked for this change. Ask the person to request it here.");
    if (!await roleFor(db, scope.id, actor.userId) || (scope.kind === "dm" && scope.ownerId !== actor.userId)) return refused("Access denied.");
    const entries = await history(db, task.id);
    const asked = entries.findLastIndex(entry => entry.role === "user" && entry.content.some(block => block.type === "text" && !block.text.startsWith(editNotePrefix)));
    if (connectorResults(entries.slice(asked + 1)).some(result => !result.is_error)) return refused("Not applied, because external content was read after the request. Tell the person exactly what you would change and ask them to confirm. Apply it after their reply.");
    return call.name === "memory" ? this.changeNote(db, scope, task, effect.id, actor, call.input) : this.changeRoutine(db, scope, task, effect.id, actor, call.input);
  }
  // Runs the same command, validation and idempotency record as every other surface.
  private async internalCommand(db: Db, scope: Scope, task: Task, effectId: string, userId: string, command: unknown): Promise<Receipt> {
    const parsed = commandSchema.safeParse(command);
    if (!parsed.success) return { kind: "denied", message: "Missing or invalid fields for this action." };
    return this.commandIn(db, scope, { scopeId: scope.id, userId, key: `effect:${effectId}`, command: parsed.data }, { recordId: effectId, taskId: task.id });
  }
  private async changeNote(db: Db, scope: Scope, task: Task, effectId: string, actor: NonNullable<Effect["actor"]>, input: Extract<InternalCall, { name: "memory" }>["input"]): Promise<ToolOutcome> {
    const { action, content, memoryId } = input;
    const note = action === "remember" ? undefined : (await records(db, "memories", memorySchema, "scope_id=$1 AND id=$2", [scope.id, memoryId ?? ""]))[0];
    if (action !== "remember" && !note) return refused("This group has no note with that id.");
    const command = !note ? { kind: "remember", content, evidenceIds: [actor.sourceId] }
      : action === "correct" ? { kind: "correct_memory", memoryId: note.id, expectedRevision: note.revision, content, evidenceIds: [actor.sourceId] }
      : { kind: "set_memory", memoryId: note.id, expectedRevision: note.revision, state: "invalidated" };
    const receipt = await this.internalCommand(db, scope, task, effectId, actor.userId, command);
    if (receipt.kind === "denied") return refused(receipt.message ?? "Action denied.");
    return succeeded({ done: action, memoryId: note?.id ?? effectId, ...(receipt.message ? { message: receipt.message } : {}) });
  }
  private async changeRoutine(db: Db, scope: Scope, task: Task, effectId: string, actor: NonNullable<Effect["actor"]>, input: Extract<InternalCall, { name: "schedule" }>["input"]): Promise<ToolOutcome> {
    const { action, instruction, onlyWhenChanged } = input;
    const current = action === "create" ? undefined : (await this.liveRoutines(db, scope)).find(routine => routine.id === input.routineId);
    if (action !== "create" && !current) return refused("This group has no routine with that id. Use list.");
    let command: object;
    if (action === "create" || action === "change") {
      const timezone = current?.timezone ?? scope.timezone;
      try { new Intl.DateTimeFormat("en", { timeZone: timezone }); } catch { return refused("The group timezone is invalid. A manager has to fix it in settings."); }
      const timing = requestedTiming(input, current, timezone, this.now());
      if (typeof timing === "string") return refused(timing);
      if (action === "create" && !timing) return refused("Give everyHours or a time of day.");
      command = current
        ? { kind: "change_routine", routineId: current.id, instruction: instruction ?? undefined, onlyWhenChanged: onlyWhenChanged ?? undefined, schedule: timing ?? undefined }
        : { kind: "create_routine", instruction, timezone, ...timing, onlyWhenChanged: onlyWhenChanged ?? false, budgetMicros: this.options.taskBudgetMicros };
    } else command = { kind: "set_routine", routineId: current?.id, state: action === "pause" ? "paused" : action === "resume" ? "active" : "revoked" };
    const receipt = await this.internalCommand(db, scope, task, effectId, actor.userId, command);
    if (receipt.kind === "denied") return refused(receipt.message ?? "Action denied.");
    const saved = first(await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, current?.id ?? effectId]));
    if (action === "pause" || action === "delete") return succeeded({ done: action, routine: this.routineSummary(saved) });
    // The application shows what was stored, so the group never relies on a paraphrase.
    await notice(db, scope, task, routineConfirmation(action === "create" ? "Scheduled" : action === "resume" ? "Resumed" : "Updated", saved), this.now());
    return succeeded({ done: action, routine: this.routineSummary(saved), note: "The group was sent a confirmation with these details. Reply in one short line without repeating them." });
  }
  private routineSummary(routine: Routine) {
    return { routineId: routine.id, instruction: routine.instruction, schedule: scheduleWords(routine), state: routine.state, nextRun: routine.state === "active" ? runTime(routine.nextAt, routine.timezone) : null, onlyWhenChanged: routine.onlyWhenChanged ?? false };
  }
  // The explicit signal that a scheduled run found nothing new. It ends the run without a post.
  private async finishQuietly(db: Db, scope: Scope, task: Task): Promise<ToolOutcome> {
    const routine = await routineFor(db, task);
    if (!routine) return refused("Only a scheduled run can finish without posting.");
    if (!routine.onlyWhenChanged) return refused("This routine always posts. Answer with the result.");
    if (!routine.lastResult) return refused("There is no earlier result to compare with. Answer with the result.");
    if (connectorResults(await history(db, task.id)).some(result => result.is_error)) return refused("A tool failed in this run. Report the failure instead.");
    const created = await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state'='succeeded'", [task.id]);
    if (created.some(effect => effect.call.name === "github_create_issue")) return refused("This run created an issue. Post the result.");
    await save(db, "tasks", { ...task, state: "completed", result: null, reason: null });
    await save(db, "routines", { ...routine, failures: 0 });
    await event(db, scope, task.id, null, "routine_quiet", { routineId: routine.id }, this.now());
    return succeeded({ done: "nothing_new" });
  }
  // Too many model calls in this chat: give the lease back for a moment.
  private async deferModel({ db, scope, row, lease }: LeasedJob): Promise<boolean> {
    const activeModels = first(await rows(db, "SELECT count(*) AS count FROM jobs WHERE workspace_id=$workspace AND scope_id=$1 AND kind='model' AND state='leased' AND expires_at>$2", [scope.id, this.now()], z.object({ count: z.coerce.number().int() }))).count;
    if (activeModels <= modelLeaseLimitPerScope) return false;
    await db.query("UPDATE jobs SET state='ready',ready_at=$2,token=NULL,worker_id=NULL,expires_at=NULL WHERE workspace_id=$workspace AND id=$1 AND token=$3", [row.id, this.now() + deferredClaimMs, lease.token]);
    return true;
  }
  // Holds the worst case against the workspace, scope and task budgets. False when it does not fit.
  private async reserve(db: Db, scope: Scope, task: Task, token: string, sources: Source[], memories: Memory[]): Promise<boolean> {
    const workspace = first(await rows(db, "SELECT budget,held,spent,authority_revision FROM workspaces WHERE id=$workspace AND id=$1", [scope.workspaceId], workspaceRowSchema));
    const scopeTotals = first(await rows(db, "SELECT held,spent FROM scopes WHERE workspace_id=$workspace AND id=$1", [scope.id], totalsSchema));
    const taskTotals = first(await rows(db, "SELECT held,spent FROM tasks WHERE workspace_id=$workspace AND id=$1", [task.id], totalsSchema));
    const amount = this.options.modelReserveMicros;
    if (workspace.held + workspace.spent + amount > workspace.budget || scopeTotals.held + scopeTotals.spent + amount > scope.budgetMicros || taskTotals.held + taskTotals.spent + amount > task.budgetMicros) return false;
    const revisions = (items: (Source | Memory)[]) => JSON.stringify(items.map(item => ({ id: item.id, revision: item.revision })));
    await db.query("INSERT INTO reservations(workspace_id,scope_id,task_id,token,amount,epoch,authority_revision,sources,memories) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [scope.workspaceId, scope.id, task.id, token, amount, task.epoch, workspace.authority_revision, revisions(sources), revisions(memories)]);
    await moveBudget(db, task, amount, 0);
    return true;
  }
  // A check job is a model job keyed by its effect, so the model loops run it and stop, retry,
  // restart and budget rules apply to it unchanged.
  private async leaseCheck(job: LeasedJob, task: Task): Promise<Job | null> {
    const { db, scope, row, lease, checks } = job;
    const finish = () => db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1", [row.id]);
    const effect = (await records(db, "effects", effectSchema, "id=$1", [row.entity_id]))[0];
    if (effect?.state !== "prepared") {
      await finish();
      if (task.state === "stopping") await this.advance(db, scope, task);
      return null;
    }
    if (!checks.botValid || !checks.requesterValid) { await holdJob(db, row.id, this.now() + authorityHoldBackoffMs); return null; }
    await this.expireReservations(db, scope, task, lease.token);
    if (await this.deferModel(job)) return null;
    if (!await this.writeAllowed(db, scope, task, effect)) {
      await finish();
      await this.denyEffect(db, effect, "Current authorization denies this action.");
      await this.advance(db, scope, task);
      return null;
    }
    if (hasCredential(JSON.stringify(effect.call.input))) {
      await finish();
      const reason = "The text contains what looks like a credential or token.";
      await this.recordCheck(db, scope, task, effect, { verdict: "block", reason, model: "rule", costMicros: 0 });
      await this.blockWrite(db, scope, task, effect, reason, "rule");
      return null;
    }
    const { input, sources } = await this.checkInput(db, scope, task, effect);
    if (!await this.reserve(db, scope, task, lease.token, sources, [])) {
      await finish();
      await this.recordCheck(db, scope, task, effect, { verdict: "none", reason: "Budget reservation unavailable.", model: null, costMicros: 0 });
      await this.denyUnchecked(db, scope, task, effect, "Budget reservation unavailable.");
      return null;
    }
    await event(db, scope, task.id, null, "check_dispatched", { effectId: effect.id, hash: effect.hash, reserveMicros: this.options.modelReserveMicros }, this.now());
    return { kind: "check", lease, input, task, effectId: effect.id, chatId: scope.chatId };
  }
  // What the checker reads. Tool results and file text never go in. Assistant text goes in only as
  // the message a person replied to.
  private async checkInput(db: Db, scope: Scope, task: Task, effect: Effect): Promise<{ input: CheckInput; sources: Source[] }> {
    const at = (instant: number) => new Date(instant).toISOString();
    // A scheduled run's instruction belongs to the routine's author, even after a reply hands
    // the task to someone else.
    const occurrence = (await records(db, "events", eventSchema, "task_id=$1 AND data->>'kind'='routine_occurrence'", [task.id]))[0];
    const routineId = z.object({ routineId: z.string() }).safeParse(occurrence?.detail).data?.routineId;
    const routine = routineId ? (await records(db, "routines", routineSchema, "scope_id=$1 AND id=$2", [scope.id, routineId]))[0] : undefined;
    const steering = await records(db, "events", eventSchema, "task_id=$1 AND data->>'kind'='steering_recorded' ORDER BY rowid", [task.id]);
    const recent = await records(db, "sources", sourceSchema, "scope_id=$1 AND NOT deleted AND data->>'kind'='message' ORDER BY CAST(data->>'capturedAt' AS INTEGER) DESC,rowid DESC LIMIT $2", [scope.id, checkMessageLimit]);
    const replied = task.replyToSourceId ? (await records(db, "sources", sourceSchema, "scope_id=$1 AND id=$2 AND NOT deleted", [scope.id, task.replyToSourceId]))[0] : undefined;
    const grants = await records(db, "grants", grantSchema, "scope_id=$1", [scope.id]);
    const short = (text: string) => bound(redactCredentials(text), checkMessageBytes, textMarker);
    const input: CheckInput = {
      action: { tool: effect.call.name, input: effect.call.input, hash: effect.hash },
      requests: [
        { authorId: routine?.editedBy ?? routine?.createdBy ?? task.requesterId, at: at(task.createdAt), text: redactCredentials(task.instruction), ...(routine ? { scheduled: true } : {}) },
        ...steering.map(item => {
          const { text, answering } = steeringSchema.parse(item.detail);
          return { authorId: item.actorId ?? "unknown", at: at(item.at), text: redactCredentials(text), ...(answering === undefined ? {} : { answering: redactCredentials(answering) }) };
        }),
      ],
      allowRules: (scope.allowRules ?? []).map(redactCredentials),
      repositories: grants.flatMap(grant => grant.active && grant.kind !== "notion_scope" && grant.write ? [grant.repository] : []),
      chatMessages: recent.reverse().map(source => ({ ...(source.authorId ? { authorId: source.authorId } : {}), at: at(source.capturedAt), text: short(source.text) })),
      ...(replied ? { repliedTo: short(replied.text) } : {}),
      maxOutputTokens: this.options.maxOutputTokens,
    };
    return { input, sources: replied ? [...recent, replied] : recent };
  }
  private async writeAllowed(db: Db, scope: Scope, task: Task, effect: Effect): Promise<boolean> {
    return digest(effect.call) === effect.hash && await this.effectAllowed(db, scope, task, effect);
  }
  private async denyEffect(db: Db, effect: Effect, reason: string): Promise<void> {
    await save(db, "effects", { ...effect, state: "denied", reason, result: reason });
  }
  private async recordCheck(db: Db, scope: Scope, task: Task, effect: Effect, detail: Record<string, string | number | boolean | null>): Promise<void> {
    await event(db, scope, task.id, null, "write_checked", { effectId: effect.id, hash: effect.hash, ...detail }, this.now());
  }
  // The model gets the reason as the tool result. The group gets it in plain words.
  private async blockWrite(db: Db, scope: Scope, task: Task, effect: Effect, why: string, model: string): Promise<void> {
    const reason = bound(redactCredentials(why.replace(/\s+/g, " ").trim()) || "It was not clearly requested.", 500, "…");
    await save(db, "effects", { ...effect, state: "denied", reason, check: { verdict: "block", hash: effect.hash, model, reason }, result: `The automatic write check blocked this action: ${reason} Nothing was created. The group was already told this reason, so do not repeat it. Say in one short sentence what would help. Do not propose it again unless a person asks for it.` });
    const said = `I didn't create the GitHub issue. The automatic check blocked it: ${reason}`;
    if (routineOf(task)) { await this.endScheduledRun(db, scope, task, "write_blocked", { effectId: effect.id }, said); return; }
    const blocks = (task.blocks ?? 0) + 1;
    if (blocks < maxConsecutiveBlocks) {
      await save(db, "tasks", { ...task, blocks });
      await notice(db, scope, task, said, this.now());
      await this.advance(db, scope, task);
      return;
    }
    // Paused tasks are never queued again on their own, so no model call follows until a person acts.
    const paused: Task = { ...task, blocks, state: "paused", reason: "Blocked too many times. Reply to say what to do." };
    await this.halt(db, scope, paused, "write_blocks_limit", { blocks }, `${said}\n\nThat is ${blocks} blocked actions in a row, so I stopped. Reply to tell me what to do.`);
    await this.invalidateEffects(db, scope, paused, "Stopped after repeated blocks.");
  }
  // Fails the run, which counts toward the routine's failure limit and tells the group once.
  private async endScheduledRun(db: Db, scope: Scope, task: Task, kind: string, detail: AuditEvent["detail"], why: string): Promise<void> {
    const failed: Task = { ...task, state: "failed", reason: why };
    await this.halt(db, scope, failed, kind, detail, "");
    await this.invalidateEffects(db, scope, failed, why);
  }
  // No verdict means no action. The task waits for a person instead of asking the model again.
  private async denyUnchecked(db: Db, scope: Scope, task: Task, effect: Effect, why: string): Promise<void> {
    await this.denyEffect(db, effect, "The automatic write check could not run, so nothing was created.");
    if (routineOf(task)) { await this.endScheduledRun(db, scope, task, "write_check_unavailable", { effectId: effect.id }, "I couldn't run the automatic check, so I didn't create the GitHub issue. Nothing was created."); return; }
    const paused: Task = { ...task, state: "paused", reason: `The write check could not run. ${why}` };
    await this.halt(db, scope, paused, "write_check_unavailable", { effectId: effect.id }, "I couldn't run the automatic check, so I didn't create the GitHub issue. Nothing was created. Reply to ask again.");
    await this.invalidateEffects(db, scope, paused, "The write check could not run.");
  }
  private async leaseModel(job: LeasedJob, task: Task): Promise<Job | null> {
    const { db, scope, row, lease, checks } = job;
    if (row.entity_id !== task.id) return this.leaseCheck(job, task);
    await this.expireReservations(db, scope, task, lease.token);
    if (await this.deferModel(job)) return null;
    const resumableBlocked = task.state === "blocked" && task.reason !== "Task turn limit reached.";
    if (!scope.active || !checks.botValid || !checks.requesterValid || (!liveStates.has(task.state) && !resumableBlocked) || !await this.requesterAllowed(db, scope, task)) {
      const reason = checks.botValid ? "Current scope or requester access unavailable." : "Bot administrator access unavailable.";
      await holdJob(db, row.id, this.now() + authorityHoldBackoffMs);
      if (liveStates.has(task.state) || task.state === "blocked") await save(db, "tasks", { ...task, state: "blocked", reason });
      await this.advance(db, scope, task);
      return null;
    }
    if (!await this.completeToolResults(db, scope, task)) {
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND id=$1", [row.id]);
      const effects = await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state'='unknown'", [task.id]);
      if (effects.length) await save(db, "tasks", { ...task, state: "blocked", reason: "External outcome unknown. Reconciliation required." });
      return null;
    }
    await this.flushNotes(db, task);
    const running: Task = { ...task, state: "running", turns: task.turns + 1, reason: null };
    const input = task.turns < task.maxTurns ? await this.modelContext(db, scope, running) : null;
    if (!input || !await this.reserve(db, scope, task, lease.token, input.sources, input.memories)) {
      const blocked: Task = { ...task, state: "blocked", reason: input ? "Budget reservation unavailable." : "Task turn limit reached." };
      const detail = { reserveMicros: this.options.modelReserveMicros, turnLimit: task.maxTurns };
      if (routineOf(task)) {
        await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1", [row.id]);
        await this.halt(db, scope, blocked, "budget_blocked", detail, "");
        return null;
      }
      await save(db, "tasks", blocked);
      await progress(db, scope, blocked, settledProgress(blocked), this.now());
      await db.query("UPDATE jobs SET state='held' WHERE workspace_id=$workspace AND id=$1", [row.id]);
      await event(db, scope, task.id, null, "budget_blocked", detail, this.now());
      await notice(db, scope, blocked, `I can’t continue yet. ${blocked.reason}`, this.now());
      return null;
    }
    await save(db, "tasks", running);
    await event(db, scope, task.id, null, "model_dispatched", { epoch: task.epoch, reserveMicros: this.options.modelReserveMicros, sourceIds: input.sources.map(source => source.id) }, this.now());
    return { kind: "model", lease, input, chatId: scope.chatId };
  }
  async expireReservations(db: Db, scope: Scope, task: Task, newToken: string): Promise<void> {
    const reservations = await rows(db, "SELECT * FROM reservations WHERE workspace_id=$workspace AND task_id=$1 AND token<>$2 AND NOT settled AND NOT expired", [task.id, newToken], reservationSchema);
    for (const reservation of reservations) {
      await this.estimateReservation(db, scope, task, reservation.token);
    }
  }
  async estimateReservation(db: Db, scope: Scope, task: Task, token: string): Promise<void> {
    const reservation = (await rows(db, "SELECT * FROM reservations WHERE workspace_id=$workspace AND token=$1 AND task_id=$2 AND NOT settled AND NOT expired", [token, task.id], reservationSchema))[0];
    if (!reservation) return;
    await db.query("UPDATE reservations SET charged=amount,expired=true WHERE workspace_id=$workspace AND token=$1", [token]);
    await moveBudget(db, task, -reservation.amount, reservation.amount);
    await event(db, scope, task.id, null, "usage_estimated_after_lost_lease", { reservedMicros: reservation.amount, simulated: this.options.simulated }, this.now());
  }
  async settleReservation(db: Db, task: Task, token: string, cost: number): Promise<z.infer<typeof reservationSchema> | null> {
    const reservation = (await rows(db, "SELECT * FROM reservations WHERE workspace_id=$workspace AND token=$1 AND task_id=$2", [token, task.id], reservationSchema))[0];
    if (!reservation || reservation.settled) return null;
    const released = reservation.expired ? 0 : reservation.amount;
    await db.query("UPDATE reservations SET settled=true,charged=$2 WHERE workspace_id=$workspace AND token=$1", [token, cost]);
    await moveBudget(db, task, -released, cost - reservation.charged);
    return reservation;
  }
  async finishModel(job: Extract<Job, { kind: "model" }>, rawResult: Turn): Promise<void> {
    const result = turnSchema.parse(rawResult);
    await this.scopeTransaction(job.input.task.scopeId, async (db, scope) => {
      const task = await taskRecord(db, scope.id, job.input.task.id);
      const reservation = await this.settleReservation(db, task, job.lease.token, result.usage.costMicros);
      if (!reservation) return;
      // A zero on the first repeatable turn is expected: the shared prefix is still tiny. Only a
      // drop from a previously cached turn says the prefix was actually broken. Read the prior
      // turn before recording this one, or the lookup finds this turn and always sees zero.
      const previousUsage = (await rows(db, "SELECT data FROM events WHERE workspace_id=$workspace AND task_id=$1 AND data->>'kind'='usage_reconciled' ORDER BY rowid DESC LIMIT 1", [task.id], z.object({ data: z.object({ detail: z.object({ cachedInputTokens: z.number().optional() }).passthrough() }).passthrough() })))[0];
      await event(db, scope, task.id, null, "usage_reconciled", { ...result.usage, requestId: digest(result.requestId) }, this.now());
      if (result.usage.cachedInputReported && result.usage.cachedInputTokens === 0 && (previousUsage?.data.detail.cachedInputTokens ?? 0) > 0) {
        await event(db, scope, task.id, null, "cache_break", { inputTokens: result.usage.inputTokens, requestId: digest(result.requestId) }, this.now());
      }
      const row = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema))[0];
      const workspace = first(await rows(db, "SELECT budget,held,spent,authority_revision FROM workspaces WHERE id=$workspace AND id=$1", [scope.workspaceId], workspaceRowSchema));
      const authorized = scope.active && await this.requesterAllowed(db, scope, task);
      const valid = row?.state === "leased" && row.token === job.lease.token && (row.expires_at ?? 0) >= this.now() && task.epoch === reservation.epoch && workspace.authority_revision === reservation.authority_revision && liveStates.has(task.state) && authorized;
      await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1 AND token=$2", [job.lease.id, job.lease.token]);
      if (!valid) {
        await event(db, scope, task.id, null, "model_result_fenced", { epoch: reservation.epoch, currentEpoch: task.epoch }, this.now());
        if (row?.token === job.lease.token && task.epoch === reservation.epoch && liveStates.has(task.state) && authorized) {
          const queued: Task = { ...task, state: "queued" };
          await save(db, "tasks", queued);
          await queue(db, scope, task.id, "model", task.id, {}, this.now());
          await this.advance(db, scope, task);
        }
        return;
      }
      const toolIds = result.message.content.filter(block => block.type === "tool_use").map(block => block.id);
      if (result.message.role !== "assistant" || toolIds.length !== new Set(toolIds).size) { await this.blockModel(db, scope, task, "Provider returned an invalid assistant message or repeated tool identifier."); return; }
      const sequence = await append(db, task, result.message);
      const progressed: Task = { ...task, ...(result.compaction ? { compaction: result.compaction } : {}) };
      await save(db, "tasks", progressed);
      if (result.outcome === "tools") await this.prepareTools(db, scope, progressed, result.message, sequence);
      else await this.settleAnswer(db, scope, progressed, result, job.input.sources);
    });
  }
  async finishCheck(job: Extract<Job, { kind: "check" }>, rawResult: CheckResult): Promise<void> {
    const result = checkResultSchema.parse(rawResult);
    await this.scopeTransaction(job.task.scopeId, async (db, scope) => {
      const task = await taskRecord(db, scope.id, job.task.id);
      const reservation = await this.settleReservation(db, task, job.lease.token, result.usage.costMicros);
      if (!reservation) return;
      const row = first(await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema));
      const effect = first(await records(db, "effects", effectSchema, "id=$1", [job.effectId]));
      const workspace = first(await rows(db, "SELECT budget,held,spent,authority_revision FROM workspaces WHERE id=$workspace AND id=$1", [scope.workspaceId], workspaceRowSchema));
      // The verdict covers one exact action under the epoch, policy, grants and rules it saw.
      const allowed = effect.state === "prepared" && await this.writeAllowed(db, scope, task, effect);
      const applied = allowed && row.state === "leased" && row.token === job.lease.token && (row.expires_at ?? 0) >= this.now() && effect.hash === job.input.action.hash && task.epoch === reservation.epoch && workspace.authority_revision === reservation.authority_revision;
      const { costMicros, inputTokens, outputTokens, simulated } = result.usage;
      await this.recordCheck(db, scope, task, effect, { verdict: result.verdict ?? "none", reason: bound(redactCredentials(result.reason), 500, "…"), model: result.model, costMicros, inputTokens, outputTokens, simulated, applied });
      if (row.token !== job.lease.token) return;
      // Something outside the action changed, such as an edited message. Check it again.
      if (!applied && allowed) {
        await db.query("UPDATE jobs SET state='ready',ready_at=$3,token=NULL,worker_id=NULL,expires_at=NULL WHERE workspace_id=$workspace AND id=$1 AND token=$2", [row.id, job.lease.token, this.now()]);
        return;
      }
      await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1 AND token=$2", [row.id, job.lease.token]);
      if (!applied) {
        if (effect.state === "prepared") await this.denyEffect(db, effect, "Current authorization denies this action.");
        if (effect.state === "prepared" || task.state === "stopping") await this.advance(db, scope, task);
        return;
      }
      if (result.verdict === null) { await this.denyUnchecked(db, scope, task, effect, result.reason); return; }
      if (result.verdict === "block") { await this.blockWrite(db, scope, task, effect, result.reason, result.model); return; }
      await save(db, "effects", { ...effect, state: "ready", check: { verdict: "allow", hash: effect.hash, model: result.model, reason: bound(redactCredentials(result.reason), 500, "…") } });
      await save(db, "tasks", { ...task, blocks: 0 });
      await queue(db, scope, task.id, "effect", effect.id, {}, this.now());
    });
  }
  private async prepareTools(db: Db, scope: Scope, task: Task, message: Transcript, sequence: number): Promise<void> {
    const uses = message.content.filter(block => block.type === "tool_use");
    if (!uses.length) { await this.blockModel(db, scope, task, "Provider returned tools without a tool call."); return; }
    if (await pendingJobs(db) + uses.length > pendingJobLimitPerWorkspace) {
      await append(db, task, { role: "user", content: uses.map(use => ({ type: "tool_result", tool_use_id: use.id, content: "Workspace queue capacity prevented preparing this tool.", is_error: true })) });
      const blocked: Task = { ...task, state: "blocked", reason: "Workspace pending-job limit reached. Resume after capacity becomes available." };
      await this.halt(db, scope, blocked, "queue_capacity_blocked", { kind: "effect", limit: pendingJobLimitPerWorkspace }, `I can’t continue yet. ${blocked.reason}`);
      return;
    }
    const invalid: Transcript["content"] = [];
    for (const use of uses) {
      const callResult = toolCallSchema.safeParse({ id: use.id, name: use.name, input: use.input });
      if (!callResult.success) { invalid.push({ type: "tool_result", tool_use_id: use.id, content: "Tool or input is unsupported.", is_error: true }); continue; }
      const call = callResult.data;
      const duplicate = await records(db, "effects", effectSchema, "task_id=$1 AND call_id=$2", [task.id, call.id]);
      if (duplicate.length) { invalid.push({ type: "tool_result", tool_use_id: use.id, content: "Tool call identifier was already used. Propose a fresh call.", is_error: true }); continue; }
      if (isInternalCall(call)) { await this.prepareInternal(db, scope, task, call, sequence); continue; }
      const grant = grantForCall(await records(db, "grants", grantSchema, "scope_id=$1", [scope.id]), call);
      const effect: Effect = { id: uuid(), workspaceId: scope.workspaceId, taskId: task.id, scopeId: scope.id, call, state: !grant ? "denied" : call.name === "github_create_issue" ? "prepared" : "ready", taskRevision: task.revision, policyRevision: scope.policyRevision, grantRevision: grant?.revision ?? 0, ...(grant?.connectionId ? { connectionId: grant.connectionId, connectionVersion: grant.connectionVersion } : {}), hash: digest(call), result: grant ? null : "No active resource grant permits this tool.", providerId: null, url: null, reason: grant ? null : "No active resource grant permits this tool." };
      await db.query("INSERT INTO effects(workspace_id,scope_id,task_id,id,call_id,sequence,data) VALUES($1,$2,$3,$4,$5,$6,$7)", [scope.workspaceId, scope.id, task.id, effect.id, call.id, sequence, JSON.stringify(effect)]);
      await event(db, scope, task.id, null, "effect_prepared", { effectId: effect.id, hash: effect.hash, resource: "repository" in call.input ? call.input.repository : "pageId" in call.input ? call.input.pageId : "Notion selected pages", operation: call.name, taskRevision: task.revision, policyRevision: scope.policyRevision, grantRevision: effect.grantRevision }, this.now());
      if (effect.state === "ready") await queue(db, scope, task.id, "effect", effect.id, {}, this.now());
      // The check runs as a model job keyed by the effect.
      if (effect.state === "prepared") await queue(db, scope, task.id, "model", effect.id, {}, this.now());
    }
    if (invalid.length) await append(db, task, { role: "user", content: invalid });
    const effects = await records(db, "effects", effectSchema, "task_id=$1 AND sequence=$2", [task.id, sequence]);
    const persisted = await taskRecord(db, scope.id, task.id);
    if (persisted.state !== "blocked") {
      const working: Task = { ...task, state: "running" };
      await save(db, "tasks", working);
      const call = effects.find(effect => effect.state === "ready")?.call;
      const stage = call?.name === "github_read_issues" ? `I'm reading the issues in ${call.input.repository}.` : call?.name === "github_search_issues" ? `I'm searching the issues in ${call.input.repository}.` : call?.name === "github_get_issue" ? `I'm reading issue #${call.input.number} in ${call.input.repository}.` : call?.name === "notion_search" ? "I'm searching the connected Notion pages." : call?.name === "notion_read_page" ? "I'm reading the selected Notion page." : effects.some(effect => effect.state === "prepared") ? "I'm preparing the GitHub issue." : "I'm checking the tool results.";
      await progress(db, scope, working, stage, this.now());
    }
    await this.advance(db, scope, task);
  }
  private async prepareInternal(db: Db, scope: Scope, task: Task, call: InternalCall, sequence: number): Promise<void> {
    const actor = await this.requestingMessage(db, scope, task);
    const effect: Effect = { id: uuid(), workspaceId: scope.workspaceId, taskId: task.id, scopeId: scope.id, call, state: "ready", taskRevision: task.revision, policyRevision: scope.policyRevision, grantRevision: 0, hash: digest(call), result: null, providerId: null, url: null, reason: null, ...(actor ? { actor } : {}) };
    await db.query("INSERT INTO effects(workspace_id,scope_id,task_id,id,call_id,sequence,data) VALUES($1,$2,$3,$4,$5,$6,$7)", [scope.workspaceId, scope.id, task.id, effect.id, call.id, sequence, JSON.stringify(effect)]);
    await event(db, scope, task.id, null, "effect_prepared", { effectId: effect.id, hash: effect.hash, operation: `${call.name}.${call.input.action}`, taskRevision: task.revision, policyRevision: scope.policyRevision }, this.now());
    await queue(db, scope, task.id, "effect", effect.id, {}, this.now());
  }
  // The message of whoever gave this task its latest instruction. Scheduled runs and Mini App
  // instructions have none, so they cannot change notes or routines.
  private async requestingMessage(db: Db, scope: Scope, task: Task): Promise<Effect["actor"]> {
    const instructed = (await rows(db, "SELECT data->>'actorId' AS actor FROM events WHERE workspace_id=$workspace AND task_id=$1 AND data->>'kind' IN ('task_started','steering_recorded') ORDER BY rowid DESC LIMIT 1", [task.id], z.object({ actor: z.string().nullable() })))[0]?.actor;
    if (!instructed) return undefined;
    const messages = await records(db, "sources", sourceSchema, "scope_id=$1 AND NOT deleted AND data->>'authorId'=$3 AND id IN (SELECT source_id FROM messages WHERE workspace_id=$workspace AND scope_id=$1 AND task_id=$2) ORDER BY CAST(data->>'capturedAt' AS INTEGER) DESC,CAST(data->>'messageId' AS INTEGER) DESC", [scope.id, task.id, instructed]);
    // Task controls such as /status are linked to the task but ask for nothing.
    const source = messages.find(message => !/^\/\w+/.test(message.text.trim()));
    return source && { userId: instructed, sourceId: source.id };
  }
  private async settleAnswer(db: Db, scope: Scope, task: Task, result: Turn, sources: Source[]): Promise<void> {
    const partialUses = result.message.content.filter(block => block.type === "tool_use");
    if (partialUses.length) await append(db, task, { role: "user", content: partialUses.map(use => ({ type: "tool_result", tool_use_id: use.id, content: "Partial model output did not authorize dispatch.", is_error: true })) });
    const text = result.message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
    const permittedIds = new Set(sources.map(source => source.id));
    const cited = result.sourceIds.filter(id => permittedIds.has(id));
    const invalidCitations = result.sourceIds.length !== cited.length;
    const limitations = [...result.limitations, ...(invalidCitations ? ["The provider cited unavailable evidence. Those citations were removed."] : []), ...(scope.captureBoundedAt != null ? [boundedCaptureLimitation] : [])];
    const completed: Task = { ...task, state: result.outcome === "complete" ? "completed" : result.outcome === "needs_input" ? "waiting_for_input" : "failed", result: { text, sourceIds: cited, limitations }, reason: result.outcome === "incomplete" ? "Provider output incomplete. Resume after checking the limit or refusal." : null };
    await save(db, "tasks", completed);
    await event(db, scope, task.id, null, "model_turn_committed", { outcome: result.outcome, sourceIds: cited, turns: completed.turns }, this.now());
    const routine = await routineFor(db, task);
    if (routine) {
      const external = connectorResults(await history(db, task.id));
      if (result.outcome === "incomplete") { await this.routineFailed(db, scope, routine.id, "The model did not finish its answer.", true); return; }
      // The answer itself reports failed tools, so only the pause replaces it.
      if (external.length && external.every(item => item.is_error)) { if (await this.routineFailed(db, scope, routine.id, "Its tool calls failed.", false)) return; }
      else await save(db, "routines", { ...routine, failures: 0, lastResult: { at: this.now(), text: bound(text.replace(/\s*\[Source: [^\]\r\n]+\]/g, ""), 4_000, "\n[Result truncated]") } });
    }
    await progress(db, scope, completed, settledProgress(completed), this.now());
    const posted = citeSources(text, await this.sourceLinks(db, scope, [...permittedIds]));
    // The answer links what this request created, even when the model left the link out.
    const created = (await records(db, "effects", effectSchema, "task_id=$1 AND data->>'state'='succeeded'", [task.id]))
      .flatMap(effect => effect.call.name === "github_create_issue" && effect.taskRevision === task.revision && effect.url && !text.includes(effect.url) ? [effect.url] : []);
    const [answer, ...rest] = splitAnswer([conversationAnswer(posted, limitations, scope.collectedSince), ...created].join("\n\n"));
    await notice(db, scope, completed, answer, this.now(), [], undefined, "markdown", rest);
  }
  // Telegram links for messages and files captured from this scope's current supergroup.
  private async sourceLinks(db: Db, scope: Scope, ids: string[]): Promise<Map<string, string>> {
    if (!scope.chatId.startsWith("-100")) return new Map();
    const found = await rows(db, `SELECT DISTINCT s.id AS id,m.message_id AS message_id FROM sources s
      JOIN messages m ON m.workspace_id=s.workspace_id AND m.scope_id=s.scope_id AND m.message_id=s.data->>'messageId'
      JOIN sources linked ON linked.workspace_id=m.workspace_id AND linked.id=m.source_id AND linked.data->>'capturedAt'=s.data->>'capturedAt'
      WHERE s.workspace_id=$workspace AND s.scope_id=$1 AND m.chat_id=$2 AND NOT s.deleted AND s.data->>'kind' IN ('message','text_file') AND s.id IN (SELECT value FROM json_each($3))`,
      [scope.id, scope.chatId, JSON.stringify(ids)], z.object({ id: z.string(), message_id: z.number().int() }));
    return new Map(found.map(row => [row.id, `https://t.me/c/${scope.chatId.slice(4)}/${row.message_id}`]));
  }
  async blockModel(db: Db, scope: Scope, task: Task, reason: string): Promise<void> {
    await this.halt(db, scope, { ...task, state: "failed", reason }, "model_output_invalid", { reason }, `I couldn’t finish this. ${reason}`);
  }
  async effectJobValid(db: Db, job: Extract<Job, { kind: "effect" }>): Promise<boolean> {
    const dispatched = await rows(db, "SELECT effect_id FROM dispatches WHERE workspace_id=$workspace AND token=$1 AND effect_id=$2", [job.lease.token, job.effect.id], z.object({ effect_id: z.string() }));
    if (dispatched.length) return true;
    const row = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema))[0];
    return job.reconcile && row?.token === job.lease.token && row.entity_id === job.effect.id;
  }
  async finishEffect(job: Extract<Job, { kind: "effect" }>, receipt: ConnectorReceipt): Promise<void> {
    await this.scopeTransaction(job.effect.scopeId, async (db, scope) => {
      if (!await this.effectJobValid(db, job)) return;
      const effect = first(await records(db, "effects", effectSchema, "id=$1", [job.effect.id]));
      if (effect.state === "succeeded") return;
      const task = await taskRecord(db, scope.id, effect.taskId);
      const deniedRead = effect.call.name !== "github_create_issue" && (!scope.active || scope.policyRevision !== effect.policyRevision || !await this.requesterAllowed(db, scope, task) || !await this.effectResourceAllowed(db, scope, effect));
      const redacted = deniedRead || first(await rows(db, "SELECT redacted FROM effects WHERE workspace_id=$workspace AND id=$1", [effect.id], z.object({ redacted: z.boolean() }))).redacted;
      if (redacted) await db.query("UPDATE effects SET redacted=true WHERE workspace_id=$workspace AND id=$1", [effect.id]);
      const content = redacted ? "Effect receipt excluded after evidence or authorization changed." : bound(receipt.content, maxToolResultBytes, toolResultMarker);
      const succeeded: Effect = { ...effect, state: "succeeded", providerId: deniedRead ? null : receipt.providerId, url: deniedRead ? null : receipt.url, result: content, reason: null };
      await save(db, "effects", succeeded);
      const source: Source = { id: uuid(), scopeId: scope.id, text: content, revision: 1, capturedAt: this.now(), messageId: null, kind: "tool" };
      await db.query("INSERT INTO sources(workspace_id,scope_id,task_id,id,data,deleted) VALUES($1,$2,$3,$4,$5,$6)", [scope.workspaceId, scope.id, task.id, source.id, JSON.stringify(source), redacted]);
      await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND kind='effect' AND entity_id=$1", [effect.id]);
      await event(db, scope, task.id, null, "effect_succeeded", { effectId: effect.id, providerId: succeeded.providerId, url: succeeded.url, sourceId: source.id, redacted, late: task.revision !== effect.taskRevision }, this.now());
      await this.advance(db, scope, task);
      if (["paused", "stopping", "canceled"].includes(task.state)) await notice(db, scope, task, `The action completed before stopping and is retained.${succeeded.url ? ` ${succeeded.url}` : ""}`, this.now());
    });
  }
  async unknownEffect(job: Extract<Job, { kind: "effect" }>, _reason: string): Promise<void> {
    await this.scopeTransaction(job.effect.scopeId, async (db, scope) => {
      if (!await this.effectJobValid(db, job)) return;
      const effect = first(await records(db, "effects", effectSchema, "id=$1", [job.effect.id]));
      if (effect.state === "succeeded") return;
      const task = await taskRecord(db, scope.id, effect.taskId);
      await save(db, "effects", { ...effect, state: "unknown", reason: "External outcome is unknown; reconcile before retry." });
      if (liveStates.has(task.state)) {
        const blocked: Task = { ...task, state: "blocked", reason: "External outcome unknown. Reconciliation required." };
        await save(db, "tasks", blocked);
        await progress(db, scope, blocked, settledProgress(blocked), this.now());
        // A failed scheduled read is reported by the run's answer.
        if (!routineOf(task) || effect.call.name === "github_create_issue") await notice(db, scope, blocked, "I couldn't confirm the external action's outcome. I'll check it before any retry; I won't repeat the action blindly.", this.now());
      }
      const row = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema))[0];
      if (row?.token === job.lease.token) await db.query("UPDATE jobs SET state=$3,ready_at=$4 WHERE workspace_id=$workspace AND id=$1 AND token=$2", [job.lease.id, job.lease.token, (row.attempts < 4) ? "ready" : "held", this.now() + Math.min(60_000, 1000 * 2 ** row.attempts)]);
      await event(db, scope, task.id, null, "effect_unknown", { effectId: effect.id, dispatchBlocked: true }, this.now());
    });
  }
  async absentEffect(job: Extract<Job, { kind: "effect" }>, proof: string): Promise<void> {
    if (!job.reconcile || !proof.trim()) throw new Error("Absence requires authoritative reconciliation proof");
    await this.scopeTransaction(job.effect.scopeId, async (db, scope) => {
      if (!await this.effectJobValid(db, job)) return;
      const effect = first(await records(db, "effects", effectSchema, "id=$1", [job.effect.id]));
      if (effect.state !== "unknown") return;
      const task = await taskRecord(db, scope.id, effect.taskId);
      const allowed = await this.effectAllowed(db, scope, task, effect);
      await save(db, "effects", { ...effect, state: allowed ? "ready" : "denied", result: allowed ? null : "Reconciliation proved no effect. Current authority prevents retry.", reason: allowed ? null : "Current authority prevents retry." });
      await db.query("UPDATE jobs SET state=$2,ready_at=$3 WHERE workspace_id=$workspace AND id=$1 AND token=$4", [job.lease.id, allowed ? "ready" : "done", this.now(), job.lease.token]);
      await event(db, scope, task.id, null, "effect_absence_proven", { effectId: effect.id, proofHash: digest(proof), retryAllowed: allowed }, this.now());
      if (!allowed) await this.advance(db, scope, task);
    });
  }
  async finishDelivery(job: Extract<Job, { kind: "delivery" }>, messageId: number): Promise<void> {
    if (!Number.isSafeInteger(messageId)) throw new Error("Invalid delivery message ID");
    await this.scopeTransaction(job.delivery.scopeId, async (db, scope) => {
      const row = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema))[0];
      if (!row || row.token !== job.lease.token || row.state !== "leased") return;
      await db.query("UPDATE jobs SET state='done',data=$3 WHERE workspace_id=$workspace AND id=$1 AND token=$2", [job.lease.id, job.lease.token, JSON.stringify({ ...job.delivery, messageId })]);
      await db.query("INSERT INTO messages(workspace_id,scope_id,chat_id,message_id,task_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,scope_id,chat_id,message_id) DO UPDATE SET task_id=$5", [scope.workspaceId, scope.id, job.delivery.chatId, messageId, job.delivery.taskId]);
      await event(db, scope, job.delivery.taskId, null, "delivery_succeeded", { deliveryId: job.delivery.id, messageId }, this.now());
      // Queuing the next part only now keeps parts in order across retries and restarts.
      const [next, ...rest] = job.delivery.rest ?? [];
      if (next !== undefined) {
        const part: Delivery = { ...job.delivery, id: uuid(), text: next, rest };
        await queue(db, scope, part.taskId, "delivery", part.id, part, this.now());
      }
      if (job.delivery.purpose === "progress" && job.delivery.taskId) {
        const task = await taskRecord(db, scope.id, job.delivery.taskId);
        if (task.state !== "queued" && task.state !== "running" && job.delivery.buttons.length) await progress(db, scope, task, settledProgress(task), this.now());
      }
    });
  }
  async fail(job: Job, _reason: string, failure?: ModelCallError): Promise<void> {
    if (job.kind === "effect") { await this.unknownEffect(job, "External outcome unknown."); return; }
    const scopeId = job.kind === "model" ? job.input.task.scopeId : job.kind === "check" ? job.task.scopeId : job.delivery.scopeId;
    await this.scopeTransaction(scopeId, async (db, scope) => {
      const row = (await rows(db, "SELECT * FROM jobs WHERE workspace_id=$workspace AND id=$1", [job.lease.id], jobRowSchema))[0];
      if (job.kind === "delivery") {
        if (row?.token !== job.lease.token || row.state !== "leased") return;
        await db.query("UPDATE jobs SET state=$3,ready_at=$4 WHERE workspace_id=$workspace AND id=$1 AND token=$2", [row.id, job.lease.token, row.attempts < 5 ? "ready" : "held", this.now() + Math.min(60_000, 1000 * 2 ** row.attempts)]);
        await event(db, scope, job.delivery.taskId, null, row.attempts < 5 ? "delivery_retry_scheduled" : "delivery_failed", { deliveryId: job.delivery.id, attempts: row.attempts, reason: "Delivery failed; action and task remain recorded." }, this.now());
        return;
      }
      const task = await taskRecord(db, scope.id, job.kind === "model" ? job.input.task.id : job.task.id);
      if (failure?.unbilled) await this.settleReservation(db, task, job.lease.token, 0);
      else await this.estimateReservation(db, scope, task, job.lease.token);
      // Steer, stop and resume replace the lease token or move the epoch, so they beat a retry.
      if (row?.token !== job.lease.token) return;
      const epoch = job.kind === "model" ? job.input.task.epoch : job.task.epoch;
      const superseded = task.epoch !== epoch || task.state === "stopping" || task.state === "canceled";
      const { retries } = modelJobSchema.parse(row.data);
      const delay = modelRetryDelaysMs[retries];
      const effect = job.kind === "check" ? first(await records(db, "effects", effectSchema, "id=$1", [job.effectId])) : null;
      if (!superseded && (!effect || effect.state === "prepared") && failure?.retryable && delay !== undefined && liveStates.has(task.state)) {
        const delayMs = Math.max(delay, Math.min(failure.retryAfterMs ?? 0, maxRetryAfterMs));
        // Give the turn back: a retry repeats the same turn. A check does not use one.
        if (!effect) await save(db, "tasks", { ...task, state: "queued", turns: task.turns - 1 });
        await db.query("UPDATE jobs SET state='ready',ready_at=$3,data=$4,token=NULL,worker_id=NULL,expires_at=NULL WHERE workspace_id=$workspace AND id=$1 AND token=$2", [row.id, job.lease.token, this.now() + delayMs, JSON.stringify({ retries: retries + 1 })]);
        await event(db, scope, task.id, null, effect ? "write_check_retry_scheduled" : "model_retry_scheduled", { retry: retries + 1, delayMs, unbilled: failure.unbilled }, this.now());
        return;
      }
      await db.query("UPDATE jobs SET state='done' WHERE workspace_id=$workspace AND id=$1 AND token=$2", [row.id, job.lease.token]);
      const estimatedMicros = failure?.unbilled ? 0 : this.options.modelReserveMicros;
      if (job.kind === "check" && effect) {
        await this.recordCheck(db, scope, task, effect, { verdict: "none", reason: "The check could not run.", model: job.model ?? null, costMicros: estimatedMicros });
        if (!superseded && effect.state === "prepared" && liveStates.has(task.state)) { await this.denyUnchecked(db, scope, task, effect, "The check call failed."); return; }
        if (effect.state === "prepared") await this.denyEffect(db, effect, "The automatic write check could not run, so nothing was created.");
        await this.advance(db, scope, task);
        return;
      }
      if (superseded) { await this.advance(db, scope, task); return; }
      const failed: Task = { ...task, state: "failed", reason: failure?.unbilled ? "Model call failed. The failed request was not charged." : "Model call failed. Usage is conservatively estimated until a receipt arrives." };
      await this.halt(db, scope, failed, "model_failed", { reason: failed.reason, estimatedMicros }, failure?.notice ?? "I couldn’t finish because the model call failed. Check the provider configuration, then reply with /resume to try again.");
    });
  }
  async close(): Promise<void> {
    try { await this.isolated(async () => undefined); }
    finally { await this.connection.close(); }
  }
}

export async function openStore(options: StoreOptions): Promise<Store> {
  z.object({ databasePath: z.string().min(1).optional(), modelReserveMicros: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), maxOutputTokens: z.number().int().positive(), maxTurns: z.number().int().positive(), taskBudgetMicros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), leaseMs: z.number().int().min(100).max(3_600_000), simulated: z.boolean(), passiveSourceLimitPerScope: z.number().int().positive().optional(), passiveFloodWindowMs: z.number().int().positive().optional(), passiveFloodMaxCaptures: z.number().int().positive().optional() }).parse(options);
  assertBackend(options);
  const connection = options.d1
    ? connectD1Database(options.d1)
    : (await import("./connection.js")).connectDatabase(options.databasePath!);
  const store = new SQLiteStore(options, connection);
  try {
    // Route migration through the transaction wrapper, not connection.migrate() directly.
    // On the Node backend migrate() runs raw DDL, so calling it here would apply the schema
    // in autocommit with no rollback, and would skip the PRAGMA journal_mode=DELETE that
    // inDatabaseTransaction sets before it begins. On D1 this also keeps migration behind
    // the same gate every other operation uses.
    await store.isolated(async () => undefined);
    await store.settleLegacyApprovals();
    return store;
  } catch (error) {
    // A failure in close() must not replace the startup error that explains the real cause.
    await store.connection.close()?.catch(() => undefined);
    throw error;
  }
}
