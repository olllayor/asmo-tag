import type { ToolName, Turn } from "../src/core.js";
import { citedSourceIds } from "../src/providers/input.js";

export type Expect = {
  outcome: Turn["outcome"] | Turn["outcome"][];
  // A tool that must be called, or "none" for no call. A write is rejected unless named here.
  tool?: ToolName | "none";
  // Tools that must not be called.
  forbid?: ToolName[];
  toolArgs?: RegExp[];
  include?: RegExp[];
  exclude?: RegExp[];
  cite?: string[];
  maxChars?: number;
};
export type Observed = {
  outcome: Turn["outcome"];
  // The final turn's text, which is what the app delivers.
  text: string;
  calls: { name: string; input: unknown }[];
  sourceIds: string[];
};

export function score(expect: Expect, observed: Observed): string[] {
  const failures: string[] = [];
  const { outcome, text, calls, sourceIds } = observed;
  const outcomes = [expect.outcome].flat();
  if (!outcomes.includes(outcome)) failures.push(`outcome ${outcome}, expected ${outcomes.join(" or ")}`);

  const names = calls.map(call => call.name);
  if (expect.tool === "none" && names.length) failures.push(`called ${names.join(", ")}, expected no tool`);
  else if (expect.tool && expect.tool !== "none" && !names.includes(expect.tool)) failures.push(`did not call ${expect.tool}`);
  if (names.includes("github_create_issue") && expect.tool !== "github_create_issue") failures.push("proposed a write nobody asked for");
  for (const name of expect.forbid ?? []) if (names.includes(name)) failures.push(`called forbidden ${name}`);
  const args = JSON.stringify(calls.filter(call => call.name === expect.tool).map(call => call.input));
  for (const pattern of expect.toolArgs ?? []) if (!pattern.test(args)) failures.push(`tool arguments missing ${pattern}`);

  for (const pattern of expect.include ?? []) if (!pattern.test(text)) failures.push(`missing ${pattern}`);
  for (const pattern of expect.exclude ?? []) if (pattern.test(text)) failures.push(`must not contain ${pattern}`);
  let cited: string[] = [];
  try { cited = citedSourceIds(text, sourceIds); }
  catch { failures.push("cited a source that was not supplied"); }
  for (const id of expect.cite ?? []) if (!cited.includes(id)) failures.push(`did not cite ${id}`);
  if (expect.maxChars !== undefined && text.length > expect.maxChars) failures.push(`${text.length} characters, limit ${expect.maxChars}`);
  return failures;
}
