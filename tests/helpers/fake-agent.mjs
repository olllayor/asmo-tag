// A scripted ACP agent. It reads the prompt, and each line "do <json>" in the task instruction is
// one step: call tools (in parallel), say text, exit, hang, fail with an ACP error, or ask permission.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const log = entry => appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const sessions = new Map();
const permissions = new Map();
let next = 0;
async function mcp({ url, headers }, method, params) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...Object.fromEntries(headers.map(item => [item.name, item.value])) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++next, method, params }) });
  return (await response.json()).result;
}
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
async function prompt(id, { sessionId, prompt: [{ text }] }) {
  const session = sessions.get(sessionId);
  session.script ??= [...text.split("<conversation>")[0].matchAll(/^do (.*)$/gm)].map(match => JSON.parse(match[1]));
  log({ prompt: text });
  for (let step = session.script.shift(); step; step = session.script.shift()) {
    if (step.tools) {
      const results = await Promise.all(step.tools.map(async ([name, input]) => {
        const toolCallId = String(++next);
        update(sessionId, { sessionUpdate: "tool_call", toolCallId, name: `asmo_${name}`, status: "pending" });
        const result = await mcp(session.server, "tools/call", { name, arguments: input, _meta: { "ai.opencode/sessionID": step.as ?? sessionId } });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
        return result;
      }));
      log({ results: results.map(result => ({ text: result.content[0].text, isError: result.isError })) });
    }
    if (step.say !== undefined) say(sessionId, step.say);
    if (step.foreign) update(sessionId, { sessionUpdate: "tool_call", toolCallId: "f", name: step.foreign, status: "completed" });
    if (step.ask) {
      const requestId = ++next;
      const outcome = await new Promise(resolve => { permissions.set(requestId, resolve); send({ id: requestId, method: "session/request_permission", params: { sessionId, toolCall: { name: step.ask }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); });
      log({ asked: step.ask, answer: outcome.outcome.optionId });
    }
    if (step.exit) process.exit(1);
    if (step.hang) return;
    if (step.error) { send({ id, error: step.error }); return; }
    if (step.stop) break;
  }
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
}
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } });
  else if (method === "session/new") {
    const sessionId = `s${++next}`;
    sessions.set(sessionId, { server: params.mcpServers[0] });
    const { tools } = await mcp(params.mcpServers[0], "tools/list", {});
    log({ opened: sessionId, tools: tools.map(tool => tool.name) });
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") void prompt(id, params);
  else if (method === "session/delete") { sessions.delete(params.sessionId); log({ deleted: params.sessionId }); send({ id, result: {} }); }
  else if (method === undefined) permissions.get(id)?.(result);
  else if (id !== undefined) send({ id, result: {} });
});
process.stdin.on("end", () => process.exit(0));
