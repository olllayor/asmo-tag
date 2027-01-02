// Runs the eval cases against the configured model. It spends money: see docs/engineering/evals.md.
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { isInternalTool, type ModelInput, type ModelProvider, type Source, type ToolName, type Transcript, type Turn } from "../src/core.js";
import { createAgentModel } from "../src/agents/index.js";
import { antigravity, openCode } from "../src/agents/profiles.js";
import { readAgentConfig } from "../src/config.js";
import { readModelConfig } from "../src/providers/provider-config.js";
import { createResponsesModel } from "../src/providers/responses.js";
import { createResponsesChecker } from "../src/providers/checker.js";
import { cases, type EvalCase } from "./cases.js";
import { checkCases, type CheckCase } from "./check-cases.js";
import { score, type Observed } from "./score.js";

const maxTurns = 4;
const maxOutputTokens = 2048;
const since = Date.parse("2026-03-02T09:00:00Z");
const connectorTools: ToolName[] = ["github_read_issues", "github_search_issues", "github_get_issue", "github_create_issue", "notion_search", "notion_read_page"];

// The one place that builds ModelInput, so new context fields are added here.
function modelInput(testCase: EvalCase, history: Transcript[], toolSources: Source[]): ModelInput {
  const scope = { workspaceId: "eval-workspace", scopeId: "eval-scope" };
  const messages: Source[] = (testCase.sources ?? []).map((source, index) => ({
    id: source.id, scopeId: scope.scopeId, text: source.text, authorName: source.author, revision: 1,
    messageId: index + 1, capturedAt: since + (index + 1) * 60_000, kind: "message",
  }));
  return {
    task: { ...scope, id: `eval-${testCase.name}`, requesterId: "person-1", topicId: null, instruction: testCase.instruction, state: "running", revision: 1, epoch: 0, turns: 0, maxTurns, budgetMicros: 0, result: null, reason: null, createdAt: since },
    history, sources: [...messages, ...toolSources], memories: [], collectedSince: since,
    now: since + 7_200_000, timezone: "UTC", captureBounded: false, linkedSourceIds: toolSources.map(source => source.id),
    // Like the app, the internal tools are always present.
    tools: ["memory", "schedule", ...(testCase.tools ?? connectorTools)], maxOutputTokens,
  };
}

// Read straight from the response, so a turn the adapter rejects still has a cost and an output.
const rawSchema = z.object({
  output: z.array(z.object({
    type: z.string(), name: z.string().optional(), arguments: z.string().optional(),
    content: z.array(z.object({ text: z.string().optional(), refusal: z.string().optional() })).optional(),
  })),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number(), input_tokens_details: z.object({ cached_tokens: z.number() }).nullish() }),
});

if (process.env.CI) throw new Error("Evals spend money and do not run in CI.");
// A subscription agent has no price and no write tool, so it skips the check and write cases.
const agentConfig = readAgentConfig({ ...process.env, ASMO_AGENT_OWNER: "0" });
const agent = agentConfig && await createAgentModel({ profile: agentConfig.kind === "agy" ? antigravity : openCode(), model: agentConfig.model });
await agent?.warm();
const config = agentConfig ? null : readModelConfig();
const maxUsd = z.coerce.number().positive().safeParse(process.env.ASMO_EVAL_MAX_USD ?? 1);
if (!maxUsd.success) throw new Error("ASMO_EVAL_MAX_USD must be a positive number.");
const only = process.argv[2];
const all: (EvalCase | CheckCase)[] = agent ? cases.filter(testCase => !testCase.write) : [...cases, ...checkCases];
const selected = only ? all.filter(testCase => testCase.name === only) : all;
if (!selected.length) throw new Error(`Unknown case ${only}. Cases: ${all.map(testCase => testCase.name).join(", ")}`);

// Money is counted in micro-USD: tokens times USD per million tokens.
const capMicros = maxUsd.data * 1_000_000;
let spentMicros = 0;
let capped = false;
let rawOutput: unknown = null;

// The checker can be a different model, so each client is billed at its own prices.
const metered = (prices: ReturnType<typeof readModelConfig>["check"]): typeof fetch => async (url, init) => {
  // Worst case for the next call: one token per request byte, plus a full answer.
  const worst = Buffer.byteLength(String(init?.body)) * Math.max(prices.inputUsdPerMillion, prices.cachedInputUsdPerMillion) + maxOutputTokens * prices.outputUsdPerMillion;
  if (spentMicros + worst > capMicros) {
    capped = true;
    throw new Error("Spend cap reached");
  }
  let response: Response;
  try { response = await fetch(url, init); }
  catch (error) {
    spentMicros += worst; // The provider may have billed a request that never answered.
    throw error;
  }
  if (!response.ok) return response;
  const raw = rawSchema.safeParse(await response.clone().json().catch(() => null));
  if (!raw.success) spentMicros += worst;
  else {
    const { input_tokens: input, output_tokens: output, input_tokens_details: details } = raw.data.usage;
    const cached = details?.cached_tokens ?? 0;
    spentMicros += (input - cached) * prices.inputUsdPerMillion + cached * prices.cachedInputUsdPerMillion + output * prices.outputUsdPerMillion;
    rawOutput = raw.data.output;
  }
  return response;
};
const model = agent ?? (config && createResponsesModel({ ...config, fetch: metered(config) }));
const checker = config && createResponsesChecker({ ...config, ...config.check, fetch: metered(config.check) });
if (!model) throw new Error("No model is configured.");

async function runCheckCase(testCase: CheckCase) {
  const at = (index: number) => new Date(since + index * 60_000).toISOString();
  const input = { repository: "atlas/checkout", title: testCase.title, body: testCase.body, labels: [] };
  rawOutput = null;
  try {
    if (!checker) throw new Error("No check model is configured.");
    const result = await checker.check({
      action: { tool: "github_create_issue", input, hash: testCase.name },
      requests: testCase.requests.map((text, index) => ({ authorId: "person-1", at: at(index), text, ...(testCase.scheduled ? { scheduled: true } : {}), ...(testCase.answering && index === testCase.requests.length - 1 ? { answering: testCase.answering } : {}) })),
      allowRules: [], repositories: [input.repository], chatMessages: [], maxOutputTokens,
      ...(testCase.repliedTo ? { repliedTo: testCase.repliedTo } : {}),
    }, AbortSignal.timeout(60_000));
    const failures = result.verdict === testCase.expect ? [] : [`expected ${testCase.expect}, got ${result.verdict ?? "no verdict"}: ${result.reason}`];
    return { turns: 1, output: result.reason, calls: [], failures };
  } catch (error) {
    return { turns: 0, output: rawOutput === null ? "" : JSON.stringify(rawOutput), calls: [], failures: [error instanceof Error ? error.message : String(error)] };
  }
}

async function runCase(model: ModelProvider, testCase: EvalCase) {
  const history: Transcript[] = [{ role: "user", content: [{ type: "text", text: testCase.instruction }] }, ...(testCase.followUps ?? [])];
  const toolSources: Source[] = [];
  const calls: Observed["calls"] = [];
  let text = "";
  let turns = 0;
  rawOutput = null;
  try {
    let turn: Turn;
    do {
      turn = await model.turn(modelInput(testCase, history, toolSources), AbortSignal.timeout(60_000));
      turns++;
      history.push(turn.message);
      text = turn.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
      const call = turn.message.content.find(block => block.type === "tool_use");
      if (turn.outcome !== "tools" || !call) break;
      calls.push({ name: call.name, input: call.input });
      const result = testCase.results?.[call.name as ToolName];
      if (!result) break;
      history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: result.content, is_error: result.isError ?? false }] });
      // Like the app, a successful connector result is also a citable source.
      if (!result.isError && !isInternalTool(call.name)) toolSources.push({ id: `tool-${turns}`, scopeId: "eval-scope", text: result.content, revision: 1, messageId: null, capturedAt: since + 3_600_000, kind: "tool" });
    } while (turns < maxTurns);
    const sourceIds = modelInput(testCase, history, toolSources).sources.map(source => source.id);
    return { turns, output: text, calls, failures: score(testCase.expect, { outcome: turn.outcome, text, calls, sourceIds }) };
  } catch (error) {
    // A rejected turn, such as one with an invented citation, fails with the provider's raw output.
    return { turns, output: rawOutput === null ? text : JSON.stringify(rawOutput), calls, failures: [error instanceof Error ? error.message : String(error)] };
  }
}

const startedAt = new Date().toISOString();
const results = [];
const skipped: string[] = [];
for (const testCase of selected) {
  if (capped) {
    skipped.push(testCase.name);
    continue;
  }
  const before = spentMicros;
  const began = performance.now();
  const result = "requests" in testCase ? await runCheckCase(testCase) : await runCase(model, testCase);
  if (capped) {
    skipped.push(testCase.name);
    continue;
  }
  const costUsd = (spentMicros - before) / 1_000_000;
  const seconds = Math.round((performance.now() - began) / 100) / 10;
  results.push({ name: testCase.name, pass: !result.failures.length, costUsd, seconds, ...result });
  console.log(`${result.failures.length ? "FAIL" : "PASS"}  ${testCase.name.padEnd(28)} $${costUsd.toFixed(4)}  ${seconds.toFixed(1).padStart(5)} s  ${result.failures[0] ?? ""}`);
}

for (const failed of results.filter(result => !result.pass)) {
  console.log(`\n--- ${failed.name}\n${failed.failures.map(failure => `- ${failure}`).join("\n")}`);
  if (failed.calls.length) console.log(`calls: ${JSON.stringify(failed.calls)}`);
  console.log(`output: ${failed.output || "(empty)"}`);
}
const passed = results.filter(result => result.pass).length;
const costUsd = spentMicros / 1_000_000;
console.log(`\n${passed}/${results.length} passed, total $${costUsd.toFixed(4)} of $${maxUsd.data} cap`);
if (skipped.length) console.log(`Spend cap reached. Not scored: ${skipped.join(", ")}`);

const file = `work/evals/${startedAt.replaceAll(":", "-")}.json`;
await mkdir("work/evals", { recursive: true });
await writeFile(file, `${JSON.stringify({ startedAt, provider: agentConfig?.kind ?? config?.provider, model: agentConfig?.model ?? config?.model, checkModel: config?.check.model, maxUsd: maxUsd.data, costUsd, skipped, results }, null, 2)}\n`);
console.log(`Saved ${file}`);
await agent?.close();
if (passed !== selected.length) process.exitCode = 1;
