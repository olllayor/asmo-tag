// The MCP server agents call for Asmo's tools. Loopback only, one bearer token per session.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import { toolInputs, type ToolName } from "../core.js";
import { toolDescriptions } from "../providers/input.js";

export type ToolAnswer = { text: string; isError: boolean };
// `accepts` gets the call's metadata, where the agent names the session that made the call.
export type ToolSession = { tools: readonly ToolName[]; accepts(meta: Record<string, unknown>): boolean; call(name: ToolName, input: z.core.util.JSONType): Promise<ToolAnswer> };

const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxBodyBytes = 256_000;
const requestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.unknown().optional() });
const initializeSchema = z.object({ protocolVersion: z.string() });
const callSchema = z.object({ name: z.string(), arguments: z.unknown().optional(), _meta: z.record(z.string(), z.unknown()).default({}) });

function describeTool(name: ToolName) {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(toolInputs[name], { io: "input" });
  return { name, description: toolDescriptions[name], inputSchema };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator() as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function callTool(session: ToolSession, params: unknown): Promise<ToolAnswer> {
  const call = callSchema.parse(params);
  if (!session.accepts(call._meta)) return { text: "This call came from another session.", isError: true };
  const name = session.tools.find(tool => tool === call.name);
  if (!name) return { text: "This tool is not available.", isError: true };
  const input = toolInputs[name].safeParse(call.arguments ?? {});
  if (!input.success) return { text: `Invalid input. ${z.prettifyError(input.error)}`, isError: true };
  return session.call(name, input.data);
}

export async function startToolServer() {
  const sessions = new Map<string, ToolSession>();
  const server = createServer((request, response) => {
    const reply = (status: number, body?: object) => { response.writeHead(status, body ? { "content-type": "application/json" } : {}).end(body && JSON.stringify(body)); };
    void (async () => {
      const session = sessions.get(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!session) return reply(401);
      if (request.method !== "POST") return reply(405);
      const message = requestSchema.safeParse(JSON.parse(await readBody(request))).data;
      if (!message) return reply(400);
      if (message.id === undefined) return reply(202);
      const { id, method, params } = message;
      const result = (value: object) => reply(200, { jsonrpc: "2.0", id, result: value });
      if (method === "initialize") return result({ protocolVersion: protocolVersions.find(version => version === initializeSchema.parse(params).protocolVersion) ?? protocolVersions[0], capabilities: { tools: {} }, serverInfo: { name: "asmo", version: "1" } });
      if (method === "ping") return result({});
      if (method === "tools/list") return result({ tools: session.tools.map(describeTool) });
      if (method === "tools/call") {
        const answer = await callTool(session, params);
        return result({ content: [{ type: "text", text: answer.text }], isError: answer.isError });
      }
      reply(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Not supported" } });
    })().catch(() => { if (!response.headersSent) reply(400); });
  });
  // A held tool call waits for its effect, which can take longer than Node's default limit.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Tool server has no port");
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}/mcp`,
    open(session: ToolSession): string {
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, session);
      return token;
    },
    revoke(token: string) { sessions.delete(token); },
    close() { sessions.clear(); server.closeAllConnections(); server.close(); },
  };
}
export type ToolServer = Awaited<ReturnType<typeof startToolServer>>;
