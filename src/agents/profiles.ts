// How to run each vendor's own unmodified program with nothing but Asmo's tools.
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type AgentProfile = {
  name: string;
  command: string;
  login: string;
  // How the agent names an Asmo tool, and built-ins that only touch Asmo's server or itself.
  asmoTool: RegExp;
  // Where a tool call's metadata names the session that made it.
  sessionKey: string;
  harmlessTools: readonly string[];
  // Writes the agent's private configuration and returns how to start it.
  prepare(directory: string, instructions: string): Promise<{ args: string[]; env: Record<string, string> }>;
  sessionMeta?: object;
  // What the sandbox opens beyond the private directory. The executable is always readable.
  sandbox: { execute: string[]; read: string[]; write: string[]; ports: number[]; ownServer: boolean };
  // Deletes what the agent stored about a session it cannot delete itself.
  forget?(directory: string, sessionId: string): Promise<void>;
};

const home = (path: string) => join(homedir(), path);

export const antigravity: AgentProfile = {
  name: "Antigravity", command: "agy", login: "agy",
  // From its second session on, agy adds a hash of the server's settings to the name.
  asmoTool: /^mcp_asmo_(?:[0-9a-f]{8}_)?(.+)$/, harmlessTools: ["list_resources", "read_resource", "manage_task"],
  sessionKey: "antigravity.google/conversation_id",
  async prepare(directory, instructions) {
    const agents = join(directory, "gemini/config/agents");
    await mkdir(agents, { recursive: true });
    // An empty tool list removes the shell, file and web tools. MCP tools stay.
    await writeFile(join(agents, "asmo.md"), `---\nname: asmo\ndescription: Asmo Tag\nmainAgent: true\ntools: []\n---\n${instructions}\n`);
    return { args: ["acp", "--gemini-dir", join(directory, "gemini"), "--agent", "asmo", "--disable-telemetry"], env: {} };
  },
  sessionMeta: { antigravity: { eagerMcpServers: ["asmo"] } },
  // The login lives in the macOS keychain, which agy reads through `security`. The sandbox cannot
  // limit which item `security` reads, and items saved by command line tools need no prompt.
  sandbox: { execute: ["/usr/bin/security"], read: [home("Library/Keychains/login.keychain-db")], write: [], ports: [], ownServer: false },
  async forget(directory, sessionId) {
    const root = join(directory, "gemini");
    const stored = (await readdir(root, { recursive: true })).filter(path => path.includes(sessionId));
    await Promise.all(stored.map(path => rm(join(root, path), { recursive: true, force: true })));
  },
};

// `providers` and `ports` let tests point OpenCode at a local model.
export function openCode({ providers, ports = [] }: { providers?: object; ports?: number[] } = {}): AgentProfile {
  return {
    name: "OpenCode", command: "opencode", login: "opencode auth login",
    asmoTool: /^asmo_(.+)$/, harmlessTools: [], sessionKey: "ai.opencode/sessionID",
    async prepare(directory, instructions) {
      const config = {
        update: "disable", share: "disabled", snapshots: false, default_agent: "asmo", ...(providers ? { providers } : {}),
        agents: {
          asmo: { mode: "primary", system: instructions, permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "asmo_*", resource: "*", effect: "allow" }] },
          title: { disabled: true },
        },
      };
      return {
        args: ["acp"],
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
          XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state"),
        },
      };
    },
    // The login and the session database live here. Sessions are deleted after each answer.
    sandbox: { execute: [], read: [], write: [home(".local/share/opencode"), home(".cache/opencode")], ports, ownServer: true },
  };
}
