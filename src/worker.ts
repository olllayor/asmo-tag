import type { IssueConnector, Job, Messenger, ModelProvider, Store } from "./core.js";

export class Worker {
  private readonly active = new Map<string, AbortController>();
  constructor(private readonly store: Store, private readonly model: ModelProvider, private readonly connector: IssueConnector, private readonly messenger: Messenger) {}

  interrupt(taskId: string) { this.active.get(taskId)?.abort(); }

  async step(workerId: string, signal: AbortSignal = new AbortController().signal, kind?: Job["kind"]): Promise<boolean> {
    const job = await this.store.claim(workerId, kind);
    if (!job) return false;
    const deadline = AbortSignal.timeout(Math.max(1, job.lease.expiresAt - Date.now() - 100));
    const control = new AbortController();
    const bounded = AbortSignal.any([signal, deadline, control.signal]);
    if (job.kind === "model") this.active.set(job.input.task.id, control);
    try {
      if (job.kind === "model") {
        const stopTyping = this.typing(job.chatId, job.input.task.topicId, bounded);
        // Stop before the answer is queued, so a late refresh cannot follow it into the chat.
        const turn = await this.model.turn(job.input, bounded).finally(stopTyping);
        await this.store.finishModel(job, turn);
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
    } catch {
      if (job.kind === "effect") await this.store.unknownEffect(job, "Connector outcome could not be confirmed. Reconciliation is required.");
      else await this.store.fail(job, bounded.aborted ? "Request interrupted or deadline exceeded." : "Provider or delivery request failed. Inspect configuration and task state.");
    } finally {
      if (job.kind === "model" && this.active.get(job.input.task.id) === control) this.active.delete(job.input.task.id);
    }
    return true;
  }

  // Telegram clears a chat action after 5 seconds. Best effort: it never affects the job.
  private typing(chatId: string, topicId: number | null, signal: AbortSignal): () => void {
    const control = new AbortController();
    const bounded = AbortSignal.any([signal, control.signal]);
    const send = () => { void Promise.resolve().then(() => this.messenger.typing?.(chatId, topicId, bounded)).catch(() => {}); };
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
