import type { D1Database } from "./store/d1.js";
import type { CheckInput, CheckResult } from './check.js';
import { z } from 'zod';

export const id = z.string().min(1).max(128);
export const micros = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const roleSchema = z.enum(['owner', 'manager', 'member']);
// Plain sentences a manager wrote for the write check. They never override a hard block or a grant.
export const allowRulesSchema = z.array(z.string().trim().min(1).max(1024)).max(50);
export const scopeSchema = z.object({
  id,
  workspaceId: id,
  kind: z.enum(['group', 'dm', 'workspace']),
  chatId: z.string(),
  ownerId: z.string().nullable(),
  name: z.string(),
  active: z.boolean(),
  workspacePublic: z.boolean(),
  timezone: z.string(),
  policyRevision: z.number().int().positive(),
  collectedSince: z.number(),
  budgetMicros: micros,
  captureBoundedAt: z.number().nullable().optional(),
  allowRules: allowRulesSchema.optional(),
});
export type Scope = z.infer<typeof scopeSchema>;
export const sourceSchema = z.object({
  id,
  scopeId: id,
  text: z.string(),
  revision: z.number().int().positive(),
  messageId: z.number().int().nullable(),
  capturedAt: z.number(),
  kind: z.enum(['message', 'text_file', 'tool']),
  authorId: id.optional(),
  authorName: z.string().optional(),
});
export type Source = z.infer<typeof sourceSchema>;
export const memorySchema = z.object({
  id,
  scopeId: id,
  content: z.string(),
  evidenceIds: z.array(id),
  revision: z.number().int().positive(),
  state: z.enum(['active', 'candidate', 'rejected', 'invalidated']),
  authorId: id,
  correctedByHuman: z.boolean(),
});

export type Memory = z.infer<typeof memorySchema>;

export const answerSchema = z.object({
  text: z.string(),
  sourceIds: z.array(id),
  limitations: z.array(z.string()),
});

export type Answer = z.infer<typeof answerSchema>;

export const taskSchema = z.object({
  id,
  workspaceId: id,
  scopeId: id,
  requesterId: id,
  topicId: z.number().int().nullable(),
  instruction: z.string(),
  state: z.enum([
    'queued',
    'running',
    'waiting_for_input',
    // Stored by earlier versions. Nothing enters it now.
    'waiting_for_approval',
    'stopping',
    'paused',
    'blocked',
    'completed',
    'failed',
    'canceled',
  ]),
  revision: z.number().int().positive(),
  epoch: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  maxTurns: z.number().int().positive(),
  budgetMicros: micros,
  result: answerSchema.nullable(),
  reason: z.string().nullable(),
  createdAt: z.number(),
  // Set once a request overflows. The dropped head of the transcript is replaced by a summary so
  // later turns send one stable, short prefix instead of dropping a different window each turn.
  compaction: z.object({ entries: z.number().int().nonnegative(), summary: z.string() }).optional(),
  // Source of the message the request replied to. Null when that message was never captured.
  replyToSourceId: id.nullable().optional(),
  // Writes the check blocked in a row. A person's reply or resume clears it.
  blocks: z.number().int().nonnegative().optional(),
});
export type Task = z.infer<typeof taskSchema>;

const repositoryName = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
export const toolInputs = {
  notion_search: z.object({ query: z.string().min(1).max(1000) }).strict(),
  notion_read_page: z.object({ pageId: z.uuid() }).strict(),
  github_read_issues: z.object({ repository: repositoryName }).strict(),
  github_search_issues: z.object({ repository: repositoryName, query: z.string().min(1).max(256) }).strict(),
  github_get_issue: z.object({ repository: repositoryName, number: z.number().int().positive() }).strict(),
  github_create_issue: z
    .object({
      repository: repositoryName,
      title: z.string().min(1).max(256),
      body: z.string().min(1).max(20000),
      labels: z.array(z.string().min(1).max(50)).max(10).default([]),
    })
    .strict(),
  // Unused fields are null. The store checks them per action and answers with a tool error.
  memory: z
    .object({
      action: z.enum(['remember', 'list', 'correct', 'forget']),
      content: z.string().max(4000).nullable().default(null),
      memoryId: z.string().max(128).nullable().default(null),
    })
    .strict(),
  schedule: z
    .object({
      action: z.enum(['create', 'list', 'change', 'pause', 'resume', 'delete', 'nothing_new']),
      routineId: z.string().max(128).nullable().default(null),
      instruction: z.string().max(4000).nullable().default(null),
      everyHours: z.number().nullable().default(null),
      time: z.string().max(5).nullable().default(null),
      weekdays: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])).max(7).nullable().default(null),
      onlyWhenChanged: z.boolean().nullable().default(null),
    })
    .strict(),
};
export type ToolName = keyof typeof toolInputs;
// Authorized by the read grant, never checked, safe to repeat.
export const githubReadTools: readonly ToolName[] = ['github_read_issues', 'github_search_issues', 'github_get_issue'];
export const toolCallSchema = z.discriminatedUnion('name', [
  z.object({ id, name: z.literal('notion_search'), input: toolInputs.notion_search }),
  z.object({ id, name: z.literal('notion_read_page'), input: toolInputs.notion_read_page }),
  z.object({ id, name: z.literal('github_read_issues'), input: toolInputs.github_read_issues }),
  z.object({ id, name: z.literal('github_search_issues'), input: toolInputs.github_search_issues }),
  z.object({ id, name: z.literal('github_get_issue'), input: toolInputs.github_get_issue }),
  z.object({ id, name: z.literal('github_create_issue'), input: toolInputs.github_create_issue }),
  z.object({ id, name: z.literal('memory'), input: toolInputs.memory }),
  z.object({ id, name: z.literal('schedule'), input: toolInputs.schedule }),
]);
export type ToolCall = z.infer<typeof toolCallSchema>;
// Internal tools: the store runs them itself, with no grant, connector or approval.
export type InternalCall = Extract<ToolCall, { name: 'memory' | 'schedule' }>;
export const isInternalTool = (name: string) => name === 'memory' || name === 'schedule';
export const isInternalCall = (call: ToolCall): call is InternalCall => isInternalTool(call.name);
export const blockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('tool_use'), id, name: z.string(), input: z.json() }),
  z.object({
    type: z.literal('tool_result'),
    tool_use_id: id,
    content: z.string(),
    is_error: z.boolean().default(false),
  }),
]);
export const transcriptSchema = z.object({
  role: z.enum(['user', 'assistant']), content: z.array(blockSchema),
  providerState: z.object({
    protocol: z.literal('responses'), provider: z.enum(['openai', 'deepseek']),
    endpoint: z.string(), model: z.string(), items: z.array(z.json()).max(128),
  }).optional(),
});
export type Transcript = z.infer<typeof transcriptSchema>;
export const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cachedInputReported: z.boolean().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
  costMicros: micros,
  simulated: z.boolean(),
  pricingRevision: z.string(),
});
export type Usage = z.infer<typeof usageSchema>;
export const turnSchema = z.object({
  message: transcriptSchema,
  usage: usageSchema,
  requestId: z.string(),
  outcome: z.enum(['complete', 'tools', 'needs_input', 'incomplete']),
  sourceIds: z.array(id),
  limitations: z.array(z.string()),
  compaction: z.object({ entries: z.number().int().positive(), summary: z.string().min(1) }).optional(),
});
export type Turn = z.infer<typeof turnSchema>;
export const effectSchema = z.object({
  id,
  workspaceId: id,
  taskId: id,
  scopeId: id,
  call: toolCallSchema,
  state: z.enum(['prepared', 'waiting_for_approval', 'ready', 'dispatching', 'succeeded', 'unknown', 'denied']),
  taskRevision: z.number().int(),
  policyRevision: z.number().int(),
  grantRevision: z.number().int(),
  connectionId: id.optional(),
  connectionVersion: z.number().int().positive().optional(),
  hash: z.string(),
  result: z.string().nullable(),
  providerId: z.string().nullable(),
  url: z.string().nullable(),
  reason: z.string().nullable(),
  // Whose message asked for an internal change. That person is checked again at execution.
  actor: z.object({ userId: id, sourceId: id }).optional(),
  // The verdict on a write, bound to the hash of the action that was reviewed.
  check: z.object({ verdict: z.enum(['allow', 'block']), hash: z.string(), model: z.string(), reason: z.string() }).optional(),
});
export type Effect = z.infer<typeof effectSchema>;
export const grantSchema = z.object({
  kind: z.literal('github_repository').optional(),
  id,
  scopeId: id,
  repository: z.string(),
  read: z.boolean(),
  write: z.boolean(),
  active: z.boolean(),
  revision: z.number().int().positive(),
  connectionId: id.optional(),
  connectionVersion: z.number().int().positive().optional(),
}).or(z.object({
  kind: z.literal('notion_scope'), id, scopeId: id,
  repository: z.literal('').default(''), read: z.boolean(), write: z.literal(false).default(false),
  active: z.boolean(), revision: z.number().int().positive(),
  connectionId: id, connectionVersion: z.number().int().positive(), notionWorkspaceId: id,
}));
export type Grant = z.infer<typeof grantSchema>;
export const routineSchema = z.object({
  id,
  scopeId: id,
  instruction: z.string(),
  createdBy: id,
  // Whoever last rewrote the instruction.
  editedBy: id.optional(),
  state: z.enum(['active', 'paused', 'revoked']),
  timezone: z.string(),
  nextAt: z.number(),
  intervalMs: z.number().int().positive(),
  budgetMicros: micros,
  // Set for runs at a time of day. Absent rows step by intervalMs.
  calendar: z.object({ time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7) }).optional(),
  onlyWhenChanged: z.boolean().optional(),
  // The last posted result, for comparison in the next run. Cleared when evidence is removed.
  lastResult: z.object({ at: z.number(), text: z.string() }).optional(),
  // Failed runs in a row.
  failures: z.number().int().nonnegative().optional(),
  creatorLeftNoted: z.boolean().optional(),
});
export type Routine = z.infer<typeof routineSchema>;
export const eventSchema = z.object({
  id,
  taskId: z.string().nullable(),
  scopeId: id,
  kind: z.string(),
  actorId: z.string().nullable(),
  at: z.number(),
  detail: z.json(),
});
export type AuditEvent = z.infer<typeof eventSchema>;
export const taskViewSchema = z.object({
  task: taskSchema,
  effects: z.array(effectSchema),
  events: z.array(eventSchema),
  sources: z.array(sourceSchema),
});
export type TaskView = z.infer<typeof taskViewSchema>;
export const workspaceViewSchema = z.object({
  scope: scopeSchema,
  role: roleSchema,
  tasks: z.array(taskViewSchema),
  memories: z.array(memorySchema),
  routines: z.array(routineSchema),
  grants: z.array(grantSchema),
  usage: z.object({ heldMicros: micros, spentMicros: micros, simulated: z.boolean() }),
  // True when the scope holds more task records than one view response carries.
  limited: z.boolean(),
});
export type WorkspaceView = z.infer<typeof workspaceViewSchema>;

// Checked on new schedules only, so rows stored earlier still load.
const newCalendarSchema = routineSchema.shape.calendar.refine(calendar => !calendar || new Set(calendar.weekdays).size === calendar.weekdays.length, 'Weekdays must be unique');
export const commandSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('start'),
    instruction: z.string().min(1).max(16000),
    topicId: z.number().int().nullable().default(null),
  }),
  z.object({ kind: z.literal('steer'), taskId: id, text: z.string().min(1).max(16000) }),
  z.object({ kind: z.enum(['stop', 'resume', 'cancel']), taskId: id }),
  z.object({
    kind: z.literal('remember'),
    content: z.string().min(1).max(4000),
    evidenceIds: z.array(id).default([]),
    candidate: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal('correct_memory'),
    memoryId: id,
    expectedRevision: z.number().int().positive(),
    content: z.string().min(1).max(4000),
    // Added to the note's evidence.
    evidenceIds: z.array(id).optional(),
  }),
  // The store checks expectedRevision itself, so stale callers get a denial receipt instead of a parse error.
  z.object({ kind: z.literal('set_memory'), memoryId: id, state: z.enum(['active', 'rejected', 'invalidated']), expectedRevision: z.number().int().positive().optional() }),
  z.object({ kind: z.literal('forget_sources'), sourceIds: z.array(id).min(1).max(100) }),
  z.object({
    kind: z.literal('create_routine'),
    instruction: z.string().min(1).max(4000),
    timezone: z.string(),
    nextAt: z.number(),
    intervalMs: z.number().int().min(3_600_000).max(366 * 86_400_000),
    budgetMicros: micros,
    calendar: newCalendarSchema,
    onlyWhenChanged: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('change_routine'),
    routineId: id,
    instruction: z.string().min(1).max(4000).optional(),
    onlyWhenChanged: z.boolean().optional(),
    // Replaces the whole schedule. Without it the next run stays where it is.
    schedule: z.object({ nextAt: z.number(), intervalMs: z.number().int().min(3_600_000).max(366 * 86_400_000), calendar: newCalendarSchema }).optional(),
  }),
  z.object({ kind: z.literal('set_routine'), routineId: id, state: z.enum(['active', 'paused', 'revoked']) }),
  z.object({ kind: z.literal('revoke_grant'), grantId: id }),
  z.object({
    kind: z.literal('set_scope'),
    active: z.boolean().optional(),
    workspacePublic: z.boolean().optional(),
    timezone: z.string().optional(),
    budgetMicros: micros.optional(),
    // Replaces the whole list.
    // The total stays well inside one check request, which encodes the rules as JSON twice.
    allowRules: allowRulesSchema.refine(rules => Buffer.byteLength(JSON.stringify(JSON.stringify(rules))) <= 32_000, 'Allow rules are too long in total').optional(),
  }),
]);
export type Command = z.infer<typeof commandSchema>;
export type CommandInput = { scopeId: string; userId: string; key: string; command: Command };
export type Receipt = { kind: 'accepted' | 'duplicate' | 'ignored' | 'denied'; taskId?: string; message?: string };
export type NormalizedUpdate =
  | {
      kind: 'message';
      botId: string;
      updateId: number;
      chatId: string;
      userId: string | null;
      userName?: string;
      messageId: number;
      topicId: number | null;
      text: string;
      mentioned: boolean;
      replyTo: number | null;
      edited: boolean;
      file?: { name: string; text: string };
    }
  | {
      kind: 'callback';
      botId: string;
      updateId: number;
      chatId: string;
      userId: string;
      messageId: number;
      data: string;
    }
  | {
      kind: 'membership';
      botId: string;
      updateId: number;
      chatId: string;
      userId: string;
      role: z.infer<typeof roleSchema> | null;
      botRemoved: boolean;
    }
  | { kind: 'migration'; botId: string; updateId: number; chatId: string; newChatId: string };
export type Seed = {
  botId: string;
  workspaceId: string;
  name: string;
  ownerId: string;
  budgetMicros: number;
  scopes: Scope[];
  memberships: { scopeId: string; userId: string; role: z.infer<typeof roleSchema> }[];
  grants: Grant[];
};
export type ModelInput = {
  task: Task;
  history: Transcript[];
  sources: Source[];
  memories: Memory[];
  collectedSince: number;
  now: number;
  timezone: string;
  captureBounded: boolean;
  requesterName?: string;
  // The owner's user id when this is a private chat.
  privateTo?: string;
  // Sources the task owns or is linked to. Trimming drops these after everything else.
  linkedSourceIds: string[];
  // Absent when the request was not a reply. Empty when the replied-to message is unavailable.
  replyTargetIds?: string[];
  tools: ToolName[];
  maxOutputTokens: number;
  // Approved repository names for this group.
  repositories?: { read: string[]; write: string[] };
  // Set on a scheduled run that nobody has replied to.
  scheduledRun?: { onlyWhenChanged: boolean; previousResult?: { at: number; text: string } };
};
export interface ModelProvider {
  readonly simulated: boolean;
  turn(input: ModelInput, signal: AbortSignal): Promise<Turn>;
}
export type ConnectorReceipt = { providerId: string; url: string | null; content: string };
export type Reconciliation =
  | { kind: 'found'; receipt: ConnectorReceipt }
  | { kind: 'absent'; proof: string }
  | { kind: 'unknown'; reason: string };
export interface IssueConnector {
  readonly simulated: boolean;
  invoke(effect: Effect, signal: AbortSignal): Promise<ConnectorReceipt>;
  reconcile(effect: Effect, signal: AbortSignal): Promise<Reconciliation>;
}
export type Delivery = {
  id: string;
  taskId: string | null;
  scopeId: string;
  chatId: string;
  topicId: number | null;
  text: string;
  buttons: { text: string; data: string }[];
  messageId: number | null;
  replyTo?: number;
  format?: 'markdown';
  // Later parts of a long answer, each queued once the part before it is sent.
  rest?: string[];
  purpose?: 'acknowledgement' | 'progress' | 'settings';
};
export interface Messenger {
  readonly simulated: boolean;
  send(delivery: Delivery, signal: AbortSignal): Promise<{ messageId: number }>;
  typing?(chatId: string, topicId: number | null, signal: AbortSignal): Promise<void>;
}
export type Lease = { id: string; token: string; workerId: string; expiresAt: number };
// Telegram answered and the answer is no. Any other rejection means the check could not run.
export class AuthorityDenied extends Error {}
// A failed model request. `unbilled` means the provider definitely charged nothing: it answered
// with an HTTP error or never received the request. Anything else has an unknown outcome.
export class ModelCallError extends Error {
  readonly retryable: boolean;
  readonly unbilled: boolean;
  readonly retryAfterMs: number | null;
  // What the chat is told when the task fails. The message is for logs.
  readonly notice: string | null;
  constructor(message: string, options: { retryable: boolean; unbilled: boolean; retryAfterMs?: number | null; notice?: string }) {
    super(message);
    this.name = 'ModelCallError';
    this.retryable = options.retryable;
    this.unbilled = options.unbilled;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.notice = options.notice ?? null;
  }
}
// Current Telegram authority for an actor. Both checks reject unless the answer is a
// confirmed yes. AuthorityDenied is final; retry any other rejection before giving up.
// During an outage refresh may accept a recent cached role unless allowStale is false.
export interface AuthorityVerifier {
  refresh(scope: Scope, userId: string, options?: { allowStale: boolean }): Promise<void>;
  botAdmin(chatId: string): Promise<void>;
}

// The durable queue a job waits in. A write check waits in the model queue.
export type JobQueue = 'model' | 'effect' | 'delivery';
export type Job =
  | { kind: 'model'; lease: Lease; input: ModelInput; chatId: string }
  | { kind: 'check'; lease: Lease; input: CheckInput; task: Task; effectId: string; chatId: string; model?: string }
  | { kind: 'effect'; lease: Lease; effect: Effect; reconcile: boolean }
  | { kind: 'delivery'; lease: Lease; delivery: Delivery };
export interface Store {
  connectRepositoryGrants(scopeId: string, userId: string, connectionId: string, connectionVersion: number, repositories: string[]): Promise<void>;
  connectNotionGrant(scopeId: string, userId: string, connectionId: string, connectionVersion: number, notionWorkspaceId: string): Promise<void>;
  disconnectRepositoryGrants(scopeId: string, userId: string, connectionId: string): Promise<void>;
  seed(input: Seed): Promise<void>;
  ingest(update: NormalizedUpdate): Promise<Receipt>;
  command(input: CommandInput): Promise<Receipt>;
  view(scopeId: string, userId: string, targetTaskId?: string): Promise<WorkspaceView>;
  task(scopeId: string, userId: string, taskId: string): Promise<TaskView>;
  scopes(userId: string): Promise<Scope[]>;
  resolveChat(botId: string, chatId: string): Promise<Scope | null>;
  membership(scopeId: string, userId: string, role: z.infer<typeof roleSchema> | null): Promise<void>;
  claim(workerId: string, queue?: JobQueue): Promise<Job | null>;
  materializeRoutines(): Promise<void>;
  finishModel(job: Extract<Job, { kind: 'model' }>, result: Turn): Promise<void>;
  finishCheck(job: Extract<Job, { kind: 'check' }>, result: CheckResult): Promise<void>;
  finishEffect(job: Extract<Job, { kind: 'effect' }>, receipt: ConnectorReceipt): Promise<void>;
  unknownEffect(job: Extract<Job, { kind: 'effect' }>, reason: string): Promise<void>;
  absentEffect(job: Extract<Job, { kind: 'effect' }>, proof: string): Promise<void>;
  finishDelivery(job: Extract<Job, { kind: 'delivery' }>, messageId: number): Promise<void>;
  fail(job: Job, reason: string, failure?: ModelCallError): Promise<void>;
  bindAuthority(authority: AuthorityVerifier): void;
  close(): Promise<void>;
}
export type StoreOptions = {
  databasePath?: string;
  d1?: D1Database;
  workspaceIds?: string[];
  modelReserveMicros: number;
  maxOutputTokens: number;
  maxTurns: number;
  taskBudgetMicros: number;
  leaseMs: number;
  simulated: boolean;
  clock?: () => number;
  passiveSourceLimitPerScope?: number;
  passiveFloodWindowMs?: number;
  passiveFloodMaxCaptures?: number;
};

// Routine scheduling runs on wall-clock intent. A routine stores an IANA timezone and a
// first occurrence, and every later occurrence is derived by shifting that wall clock, so
// daylight saving moves the instant and the local time stays put. On a spring-forward gap
// the nearest valid instant is used.
const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = wallClockFormatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  wallClockFormatters.set(timeZone, created);
  return created;
}

function wallClockOffsetMs(instant: number, timeZone: string): number {
  const parts = wallClockFormatter(timeZone).formatToParts(new Date(instant));
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find(part => part.type === type)?.value;
    if (value === undefined) throw new Error(`Wall-clock part ${type} unavailable for ${timeZone}.`);
    return Number(value);
  };
  const wallAsUtc = Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute"), read("second"));
  return wallAsUtc - Math.floor(instant / 1000) * 1000;
}

function resolveWallClockInstant(wallAsUtc: number, timeZone: string): number {
  const firstPass = wallAsUtc - wallClockOffsetMs(wallAsUtc, timeZone);
  const candidate = wallAsUtc - wallClockOffsetMs(firstPass, timeZone);
  const candidateWall = candidate + wallClockOffsetMs(candidate, timeZone);
  if (candidateWall < wallAsUtc) {
    const targetOffset = wallClockOffsetMs(firstPass, timeZone);
    let low = candidate;
    let high = firstPass;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (wallClockOffsetMs(mid, timeZone) === targetOffset) high = mid;
      else low = mid + 1;
    }
    return low;
  }
  return candidate;
}

/** Wall-clock time in timeZone with its UTC offset, like "2026-12-30 14:05:09+05:00". */
export function localTime(instant: number, timeZone: string): string {
  const offset = wallClockOffsetMs(instant, timeZone);
  const wall = new Date(instant + offset).toISOString().slice(0, 19).replace("T", " ");
  const minutes = Math.round(Math.abs(offset) / 60_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${wall}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Instant of the next wall-clock occurrence, derived in timeZone rather than in UTC. */
export function nextWallClockInstant(from: number, intervalMs: number, timeZone: string): number {
  const shifted = new Date(from + wallClockOffsetMs(from, timeZone) + intervalMs);
  const wallAsUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), shifted.getUTCHours(), shifted.getUTCMinutes(), shifted.getUTCSeconds(), shifted.getUTCMilliseconds());
  return resolveWallClockInstant(wallAsUtc, timeZone);
}

/** Instant for a datetime-local value ("YYYY-MM-DDTHH:mm") read as wall-clock time in timeZone. */
export function wallClockInstant(value: string, timeZone: string): number {
  const parsed = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!parsed) throw new Error("Choose a valid local date and time.");
  const wallAsUtc = Date.UTC(Number(parsed[1]), Number(parsed[2]) - 1, Number(parsed[3]), Number(parsed[4]), Number(parsed[5]));
  return resolveWallClockInstant(wallAsUtc, timeZone);
}

