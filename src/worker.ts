import type { WriteChecker } from "./check.js";
import { ModelCallError } from "./core.js";
import type { IssueConnector, Job, JobQueue, Messenger, ModelProvider, Store } from "./core.js";

// Logs carry ids and the error message only. Parser errors quote their input, so only their
// name is kept. URLs, credentials and quoted text are redacted from the rest.
function logFailure(job: Job, error: unknown) {
  const taskId = job.kind === "model" ? job.input.task.id : job.kind === "check" ? job.task.id : job.kind === "effect" ? job.effect.taskId : job.delivery.taskId;
  const message = !(error instanceof Error) ? "Unknown error"
    : error.name === "SyntaxError" || error.name === "ZodError" ? error.name
    : error.message.replace(/https?:\/\/\S+|Bearer\s+\S+|\d+:[\w-]{20,}|\b(?:sk|gh[a-z]|github_pat|ntn|secret)[-_][\w-]{8,}|"[^"]*"/g, "[redacted]").replace(/\s+/g, " ").slice(0, 200);
  console.error(`Job failed: kind=${job.kind} job=${job.lease.id} task=${taskId ?? "none"} error=${message}`);
}

export class Worker {
  // A steered task can get a new call while the old one is still unwinding, so keep them all.
  private readonly active = new Map<string, Set<AbortController>>();
  // Without a checker every write is denied.
  constructor(private readonly store: Store, private readonly model: ModelProvider, private readonly connector: IssueConnector, private readonly messenger: Messenger, private readonly checker?: WriteChecker) {}

  interrupt(taskId: string) { for (const control of this.active.get(taskId) ?? []) control.abort(); }

  async step(workerId: string, signal: AbortSignal = new AbortController().signal, queue?: JobQueue): Promise<boolean> {
    const job = await this.store.claim(workerId, queue);
    if (!job) return false;
    const deadline = AbortSignal.timeout(Math.max(1, job.lease.expiresAt - Date.now() - 100));
    const control = new AbortController();
    const bounded = AbortSignal.any([signal, deadline, control.signal]);
    const task = job.kind === "model" ? job.input.task : job.kind === "check" ? job.task : null;
    if (task) this.active.set(task.id, (this.active.get(task.id) ?? new Set()).add(control));
    try {
      if (job.kind === "model") {
        const stopTyping = this.typing(job.chatId, job.input.task.topicId, bounded);
        // Stop before the answer is queued, so a late refresh cannot follow it into the chat.
        const turn = await this.model.turn(job.input, bounded).finally(stopTyping);
        await this.store.finishModel(job, turn);
      } else if (job.kind === "check") {
        if (!this.checker) throw new ModelCallError("No write checker is configured", { retryable: false, unbilled: true });
        const stopTyping = this.typing(job.chatId, job.task.topicId, bounded);
        const verdict = await this.checker.check(job.input, bounded).finally(stopTyping);
        await this.store.finishCheck(job, verdict);
      } else if (job.kind === "effect") {
        if (job.reconcile) {
          const result = await this.connector.reconcile(job.effect, bounded);
          if (result.kind === "found") await this.store.finishEffect(job, result.receipt);
          else if (result.kind === "absent") await this.store.absentEffect(job, result.proof);
          else await this.store.unknownEffect(job, result.reason);
        } else {
          const receipt = await this.connector.invoke(job.effect, bounded);
          await this.store.finishEffect(job, receipt);
        }
      } else {
        const sent = await this.messenger.send(job.delivery, bounded);
        await this.store.finishDelivery(job, sent.messageId);
      }
    } catch (error) {
      logFailure(job, error);
      if (job.kind === "check") job.model = this.checker?.model;
      if (job.kind === "effect") await this.store.unknownEffect(job, "Connector outcome could not be confirmed. Reconciliation is required.");
      else await this.store.fail(job, bounded.aborted ? "Request interrupted or deadline exceeded." : "Provider or delivery request failed. Inspect configuration and task state.", error instanceof ModelCallError ? error : undefined);
    } finally {
      if (task) {
        const calls = this.active.get(task.id);
        calls?.delete(control);
        if (!calls?.size) this.active.delete(task.id);
      }
    }
    return true;
  }

  // Telegram clears a chat action after 5 seconds. Best effort: it never affects the job.
  private typing(chatId: string, topicId: number | null, signal: AbortSignal): () => void {
    const control = new AbortController();
    const bounded = AbortSignal.any([signal, control.signal]);
    const send = () => { void Promise.resolve().then(() => bounded.aborted ? undefined : this.messenger.typing?.(chatId, topicId, bounded)).catch(() => {}); };
    send();
    const timer = setInterval(send, 4000);
    return () => { clearInterval(timer); control.abort(); };
  }

  async drain(limit = 200, workerId = "fixture-drain"): Promise<number> {
    let worked = 0;
    for (; worked < limit; worked++) if (!await this.step(workerId)) break;
    return worked;
  }
}
