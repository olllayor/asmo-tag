// Client side of the Agent Client Protocol: newline-delimited JSON-RPC over the agent's stdio.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";

const frameSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});
const updateSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
    content: z.unknown().optional(),
    toolCallId: z.string().optional(),
    name: z.string().optional(),
    status: z.string().optional(),
  }),
});
const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({ toolCallId: z.string().optional(), name: z.string().optional() }),
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});
export type AgentUpdate = z.infer<typeof updateSchema>["update"];

export class AgentError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) { super(message); this.name = "AgentError"; }
}

export type Launch = { command: string; args: string[]; env: Record<string, string>; cwd: string };
type Handlers = {
  update(sessionId: string, update: AgentUpdate): void;
  // Whether one tool call may run. Everything not allowed is rejected.
  permit(sessionId: string, tool: { toolCallId?: string; name?: string }): boolean;
};

export function startAgent({ command, args, env, cwd }: Launch, handlers: Handlers) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextId = 0;
  let exited = false;
  const send = (message: object) => { if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  const closed = new Promise<void>(resolve => {
    const finish = () => {
      if (exited) return;
      exited = true;
      for (const { reject } of waiting.values()) reject(new AgentError("The agent process stopped"));
      waiting.clear();
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
  });
  // A write to an exited agent fails here. The exit handler already rejects its requests.
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", line => {
    let json: unknown;
    try { json = JSON.parse(line); } catch { return; }
    const frame = frameSchema.safeParse(json).data;
    if (!frame) return;
    if (frame.method === undefined) {
      const request = typeof frame.id === "number" ? waiting.get(frame.id) : undefined;
      if (!request) return;
      waiting.delete(Number(frame.id));
      if (frame.error) request.reject(new AgentError(frame.error.message, frame.error.code, frame.error.data));
      else request.resolve(frame.result);
    } else if (frame.id === undefined) {
      const parsed = frame.method === "session/update" ? updateSchema.safeParse(frame.params).data : undefined;
      if (parsed) handlers.update(parsed.sessionId, parsed.update);
    } else if (frame.method === "session/request_permission") {
      const request = permissionSchema.safeParse(frame.params).data;
      const kind = request && handlers.permit(request.sessionId, request.toolCall) ? "allow_once" : "reject_once";
      const option = request?.options.find(item => item.kind === kind);
      send({ id: frame.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
    } else send({ id: frame.id, error: { code: -32601, message: "Not supported" } });
  });
  return {
    closed,
    request<Result extends z.ZodType>(method: string, params: object, result: Result, timeoutMs?: number): Promise<z.output<Result>> {
      const id = ++nextId;
      const reply = new Promise<unknown>((resolve, reject) => {
        if (exited) { reject(new AgentError("The agent process stopped")); return; }
        waiting.set(id, { resolve, reject });
        send({ id, method, params });
      });
      if (timeoutMs === undefined) return reply.then(value => result.parse(value));
      let timer: NodeJS.Timeout;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { waiting.delete(id); reject(new AgentError(`The agent did not answer ${method} in time`)); }, timeoutMs); });
      return Promise.race([reply, late]).finally(() => clearTimeout(timer)).then(value => result.parse(value));
    },
    notify(method: string, params: object) { send({ method, params }); },
    async stop() {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
      await closed;
      clearTimeout(force);
    },
  };
}
export type AgentProcess = ReturnType<typeof startAgent>;
