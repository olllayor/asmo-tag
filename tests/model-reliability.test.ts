import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, Scope, Store, StoreOptions, Turn } from "../src/core.js";
import { openStore } from "../src/store/index.js";
import { createResponsesModel } from "../src/providers/responses.js";
import { Worker } from "../src/worker.js";

const reserve = 1000;
const ok = (text = "Done.") => new Response(JSON.stringify({ id: "response", model: "test-model", status: "completed", output: [{ type: "message", id: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 10 } }), { headers: { "content-type": "application/json" } });
const httpError = (status: number, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { message: "secret provider body" } }), { status, headers: { "content-type": "application/json", ...headers } });
const lostConnection = () => { throw new TypeError("socket hang up with secret detail"); };
const unused = async (): Promise<never> => { throw new Error("Unexpected call"); };

describe("model reliability", () => {
  let store: Store;
  let options: StoreOptions;
  let directory: string;
  let now: number;
  let keys = 0;
  let logged: string[];
  const scope: Scope = { id: "group", workspaceId: "workspace", kind: "group", chatId: "-1", ownerId: null, name: "Group", active: true, workspacePublic: false, timezone: "UTC", policyRevision: 1, collectedSince: 0, budgetMicros: 100_000 };
  const other: Scope = { ...scope, id: "other", chatId: "-2" };

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "asmo-reliability-"));
    now = Date.now();
    logged = [];
    vi.spyOn(console, "error").mockImplementation(line => { logged.push(String(line)); });
    options = { databasePath: join(directory, "store.sqlite"), modelReserveMicros: reserve, maxOutputTokens: 2000, maxTurns: 4, taskBudgetMicros: 20_000, leaseMs: 180_000, simulated: true, clock: () => now };
    store = await openStore(options);
    await store.seed({
      botId: "bot", workspaceId: "workspace", name: "Test", ownerId: "owner", budgetMicros: 200_000, scopes: [scope, other],
      memberships: [{ scopeId: scope.id, userId: "owner", role: "owner" }, { scopeId: other.id, userId: "owner", role: "owner" }],
      grants: [{ id: "grant", scopeId: scope.id, repository: "fixture/repo", read: true, write: true, active: true, revision: 1 }],
    });
  });
  afterEach(async () => { vi.restoreAllMocks(); await store.close(); rmSync(directory, { recursive: true, force: true }); });

  function worker(model: ModelProvider) {
    return new Worker(store, model, { simulated: true, invoke: unused, reconcile: unused }, { simulated: true, send: unused });
  }
  function provider(...replies: (() => Response)[]) {
    const fetcher = vi.fn(async () => (replies.shift() ?? unused)());
    return { fetcher, model: createResponsesModel({ apiKey: "test-key", model: "test-model", inputUsdPerMillion: 1, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 1, fetch: fetcher as typeof fetch }) };
  }
  const command = (value: Parameters<Store["command"]>[0]["command"], scopeId = scope.id) => store.command({ scopeId, userId: "owner", key: `key-${++keys}`, command: value });
  async function start(scopeId = scope.id) {
    const receipt = await command({ kind: "start", instruction: "private instruction", topicId: null }, scopeId);
    if (!receipt.taskId) throw new Error("Task missing");
    return receipt.taskId;
  }
  const view = (taskId: string) => store.task(scope.id, "owner", taskId);
  const usage = async () => (await store.view(scope.id, "owner")).usage;
  async function deliveries() {
    const texts: string[] = [];
    for (let job = await store.claim("outbox", "delivery"); job?.kind === "delivery"; job = await store.claim("outbox", "delivery")) {
      texts.push(job.delivery.text);
      await store.finishDelivery(job, 100 + ++keys);
    }
    return texts;
  }
  const failures = (texts: string[]) => texts.filter(text => text.includes("model call failed"));

  it("retries a 429 after Retry-After without charging it or using a turn", async () => {
    const { fetcher, model } = provider(() => httpError(429, { "retry-after": "7" }), () => ok());
    const taskId = await start();
    await worker(model).step("a", undefined, "model");
    expect((await view(taskId)).task).toMatchObject({ state: "queued", turns: 0 });
    expect(await usage()).toMatchObject({ heldMicros: 0, spentMicros: 0 });
    expect(failures(await deliveries())).toEqual([]);

    now += 6_999;
    expect(await worker(model).step("a", undefined, "model")).toBe(false);
    now += 1;
    await worker(model).step("a", undefined, "model");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await view(taskId)).task).toMatchObject({ state: "completed", turns: 1 });
    expect((await usage()).spentMicros).toBe(20);
    expect(logged).toEqual([expect.stringMatching(new RegExp(`^Job failed: kind=model job=\\S+ task=${taskId} error=openai request failed \\(status 429\\)$`))]);
  });

  it("charges unknown outcomes, survives a restart mid-backoff and notifies once after the last attempt", async () => {
    const { fetcher, model } = provider(lostConnection, lostConnection, lostConnection);
    const taskId = await start();
    await worker(model).step("a", undefined, "model");
    expect((await usage()).spentMicros).toBe(reserve);
    await store.close();
    store = await openStore(options);
    now += 1_000;
    await worker(model).step("a", undefined, "model");
    expect(failures(await deliveries())).toEqual([]);
    now += 5_000;
    await worker(model).step("a", undefined, "model");

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect((await view(taskId)).task).toMatchObject({ state: "failed", turns: 1 });
    expect((await usage()).spentMicros).toBe(3 * reserve);
    expect(failures(await deliveries())).toHaveLength(1);
    expect(logged.join()).not.toMatch(/secret|private/);
  });

  it("charges and retries a call that runs out of lease time", async () => {
    // The worker derives its deadline from the lease, so backdating the clock leaves about 50 ms.
    now = Date.now() - 180_000 + 150;
    const model = createResponsesModel({ apiKey: "test-key", model: "test-model", inputUsdPerMillion: 1, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 1, fetch: (_url, request) => new Promise((_accept, reject) => { request?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); }) });
    const taskId = await start();
    await worker(model).step("a", undefined, "model");
    expect((await view(taskId)).task).toMatchObject({ state: "queued", turns: 0 });
    expect((await usage()).spentMicros).toBe(reserve);
  });

  it("does not retry or charge a non-retryable HTTP error", async () => {
    const { fetcher, model } = provider(() => httpError(400));
    const taskId = await start();
    await worker(model).step("a", undefined, "model");
    now += 60_000;
    expect(await worker(model).step("a", undefined, "model")).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await view(taskId)).task.state).toBe("failed");
    expect(await usage()).toMatchObject({ heldMicros: 0, spentMicros: 0 });
  });

  it("lets stop and steer win over a pending retry", async () => {
    const { fetcher, model } = provider(() => httpError(503), () => httpError(503), () => ok());
    const stopped = await start();
    await worker(model).step("a", undefined, "model");
    await command({ kind: "stop", taskId: stopped });
    now += 120_000;
    expect(await worker(model).step("a", undefined, "model")).toBe(false);
    expect((await view(stopped)).task.state).toBe("paused");
    expect(fetcher).toHaveBeenCalledTimes(1);

    const steered = await start();
    await worker(model).step("a", undefined, "model");
    await command({ kind: "steer", taskId: steered, text: "go now" });
    await worker(model).step("a", undefined, "model");
    expect((await view(steered)).task).toMatchObject({ state: "completed", turns: 1 });
  });

  it("keeps answering other chats while one model call is slow", async () => {
    let release: (turn: Turn) => void = () => undefined;
    let slowStarted: () => void = () => undefined;
    const started = new Promise<void>(accept => { slowStarted = accept; });
    const answer: Turn = { message: { role: "assistant", content: [{ type: "text", text: "Done." }] }, outcome: "complete", sourceIds: [], limitations: [], requestId: "request", usage: { inputTokens: 1, outputTokens: 1, costMicros: 1, simulated: true, pricingRevision: "fixture" } };
    const shared = worker({ simulated: true, turn: async input => {
      if (input.task.scopeId !== scope.id) return answer;
      slowStarted();
      return new Promise<Turn>(accept => { release = accept; });
    } });
    const slow = await start();
    now += 1; // The slow job is older, so it is always claimed first.
    const fast = await start(other.id);
    const first = shared.step("model-0", undefined, "model");
    await started;
    await shared.step("model-1", undefined, "model");
    expect((await store.task(other.id, "owner", fast)).task.state).toBe("completed");
    expect((await view(slow)).task.state).toBe("running");
    release(answer);
    await first;
    expect((await view(slow)).task.state).toBe("completed");
  });
});
