// The hard boundary around an agent: the operating system, not the agent's own permission rules.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { Launch } from "./acp.js";
import type { AgentProfile } from "./profiles.js";

export async function findExecutable(command: string): Promise<string | null> {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const path = join(directory, command);
    if (await access(path, constants.X_OK).then(() => true, () => false)) return realpath(path);
  }
  return null;
}

// No other program can start. Writes stay in the private directory. Nothing under the home
// folder, other volumes or temp folders is readable, and no local service except Asmo's tool
// server is reachable. The agent still needs the internet for its model.
// An agent with its own server on a random port may reach local ports, except the ones that
// `listening` says were in use before it started.
export function sandboxRules(profile: AgentProfile["sandbox"], { executable, directory, port, listening }: { executable: string; directory: string; port: number; listening: number[] }): string {
  const paths = (kind: "literal" | "subpath", values: string[]) => values.map(value => `(${kind} ${JSON.stringify(value)})`).join(" ");
  const ports = (values: (number | "*")[]) => values.map(value => `(remote ip "localhost:${value}")`).join(" ");
  return [
    "(version 1)", "(allow default)",
    "(deny process-exec*)", `(allow process-exec* ${paths("literal", [executable, ...profile.execute])})`,
    "(deny file-write*)", `(allow file-write* ${paths("subpath", [directory, "/dev", ...profile.write])})`,
    `(deny file-read-data ${paths("subpath", ["/Users", "/Volumes", "/private/tmp", "/private/var/tmp", "/private/var/folders", homedir()])})`,
    `(allow file-read-data ${paths("literal", [executable])} ${paths("subpath", [directory, ...profile.read, ...profile.write])})`,
    `(deny network-outbound ${ports(profile.ownServer ? listening : ["*"])} (remote unix-socket))`,
    `(allow network-outbound ${ports([port, ...profile.ports])} (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
  ].join("\n");
}

// Every local TCP port in use, including other users' services.
async function listeningPorts(): Promise<number[]> {
  const { stdout } = await promisify(execFile)("/usr/sbin/netstat", ["-an", "-p", "tcp"], { maxBuffer: 16_000_000 });
  return [...new Set([...stdout.matchAll(/^tcp\S*\s+\d+\s+\d+\s+\S+\.(\d+)\s.*LISTEN/gm)].map(match => Number(match[1])))];
}

export type Launcher = (profile: AgentProfile, options: { directory: string; port: number; instructions: string }) => Promise<Launch>;

export const launchSandboxed: Launcher = async (profile, { directory, port, instructions }) => {
  if (process.platform !== "darwin") throw new Error("Subscription agents need the macOS sandbox. This system has none.");
  const executable = await findExecutable(profile.command);
  if (!executable) throw new Error(`${profile.name} is not installed: ${profile.command} was not found on PATH.`);
  const { args, env } = await profile.prepare(directory, instructions);
  const rules = join(directory, "sandbox.sb");
  await writeFile(rules, sandboxRules(profile.sandbox, { executable, directory, port, listening: await listeningPorts() }));
  return {
    command: "/usr/bin/sandbox-exec", args: ["-f", rules, executable, ...args], cwd: join(directory, "work"),
    // Only these reach the agent, so no key from Asmo's own environment can.
    env: { HOME: homedir(), USER: userInfo().username, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TMPDIR: join(directory, "tmp"), ...env },
  };
};
