import OpenAI from "openai";
import type { FunctionTool, ResponseCreateParamsNonStreaming, ResponseInput } from "openai/resources/responses/responses";
import { z } from "zod";
import { serialToolLimitation } from "../conversation.js";
import { id, ModelCallError, toolCallSchema, toolInputs, turnSchema } from "../core.js";
import type { ModelProvider, Transcript, Turn } from "../core.js";
import { contextLimitations, fitRequest, instructions, prepareContext, type Context } from "./context.js";
import { citedSourceIds, modelInputSchema, toolDescriptions } from "./input.js";
import { resolveProviderProfile, responsesOptionsSchema } from "./provider-config.js";

export type ResponsesOptions = z.input<typeof responsesOptionsSchema> & { fetch?: typeof globalThis.fetch };
type Profile = ReturnType<typeof resolveProviderProfile>;
type Identity = { provider: Profile["provider"]; endpoint: string; model: string };

const itemStatus = z.enum(["in_progress", "completed", "incomplete"]);
const textPart = z.object({ type: z.literal("output_text"), text: z.string(), annotations: z.array(z.json()).default([]) }).passthrough();
const refusalPart = z.object({ type: z.literal("refusal"), refusal: z.string() }).passthrough();
const outputItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"), id: z.string().optional(), role: z.literal("assistant"),
    status: itemStatus.optional(), content: z.array(z.discriminatedUnion("type", [textPart, refusalPart])),
  }).passthrough(),
  z.object({
    type: z.literal("function_call"), id: z.string().optional(), call_id: id,
    name: z.string().min(1), arguments: z.string(), status: itemStatus.optional(),
  }).passthrough(),
  z.object({
    type: z.literal("reasoning"), id: z.string(), status: itemStatus.optional(),
    summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string() }).passthrough()).default([]),
    encrypted_content: z.string().nullable().optional(),
    content: z.array(z.object({ type: z.literal("reasoning_text"), text: z.string() }).passthrough()).optional(),
  }).passthrough(),
]);
type OutputItem = z.infer<typeof outputItemSchema>;
const outputSchema = z.array(outputItemSchema).max(128).refine(items => z.array(z.json()).safeParse(items).success, "Provider items must contain JSON data");
const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const responseSchema = z.object({
  id: z.string().min(1), model: z.string().optional(),
  status: z.enum(["completed", "incomplete", "failed", "in_progress", "queued", "cancelled"]),
  output: outputSchema,
  usage: z.object({
    input_tokens: tokenCount, output_tokens: tokenCount,
    input_tokens_details: z.object({ cached_tokens: tokenCount }).nullish(),
    output_tokens_details: z.object({ reasoning_tokens: tokenCount }).nullish(),
  }),
});

function blocks(items: OutputItem[]): Transcript["content"] {
  return items.flatMap<Transcript["content"][number]>(item => {
    if (item.type === "reasoning") return [];
    if (item.type === "message") return item.content.map(part => ({ type: "text" as const, text: part.type === "output_text" ? part.text : part.refusal }));
    let argumentsValue: unknown;
    try { argumentsValue = JSON.parse(item.arguments); }
    catch { throw new Error("Provider returned invalid function arguments"); }
    const parsed = toolCallSchema.safeParse({ id: item.call_id, name: item.name, input: argumentsValue });
    if (!parsed.success) throw new Error("Provider returned an invalid tool call");
    return [{ type: "tool_use" as const, ...parsed.data }];
  });
}

function historyItems(history: Transcript[], identity: Identity): ResponseInput {
  const items: unknown[] = [];
  const seen = new Set<string>();
  let pending = new Set<string>();
  for (const entry of history) {
    const results = entry.content.filter(block => block.type === "tool_result");
    if (pending.size && (entry.role !== "user" || results.length !== pending.size || new Set(results.map(block => block.tool_use_id)).size !== pending.size || results.some(block => !pending.has(block.tool_use_id)))) throw new Error("Missing immediate matching tool results in history");
    for (const block of entry.content) {
      if (block.type === "tool_result") {
        if (entry.role !== "user" || !pending.delete(block.tool_use_id)) throw new Error("Unmatched tool result history");
      } else {
        if (pending.size && entry.role === "user") throw new Error("Tool results must precede user text in history");
        if (block.type === "tool_use") {
          if (entry.role !== "assistant" || seen.has(block.id)) throw new Error("Invalid assistant tool history");
          if (!toolCallSchema.safeParse({ id: block.id, name: block.name, input: block.input }).success) throw new Error("Invalid tool input history");
          seen.add(block.id);
        }
      }
    }
    const state = entry.providerState;
    if (state && entry.role !== "assistant") throw new Error("Provider state requires assistant history");
    if (state && state.provider === identity.provider && state.endpoint === identity.endpoint && state.model === identity.model) {
      const parsed = outputSchema.safeParse(state.items);
      if (!parsed.success) throw new Error("Invalid provider state in history");
      if (parsed.data.some(item => item.status !== undefined && item.status !== "completed") || parsed.data.some(item => item.type === "message" && item.content.some(part => part.type === "refusal"))) throw new Error("Incomplete provider state cannot be replayed");
      if (JSON.stringify(blocks(parsed.data)) !== JSON.stringify(entry.content)) throw new Error("Provider state does not match transcript content");
      items.push(...state.items);
    } else {
      for (const block of entry.content) {
        if (block.type === "text") items.push({ role: entry.role, content: block.text });
        else if (block.type === "tool_use") items.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input) });
        else items.push({ type: "function_call_output", call_id: block.tool_use_id, output: block.is_error ? JSON.stringify({ is_error: true, content: block.content }) : block.content });
      }
    }
    pending = new Set(entry.content.filter(block => block.type === "tool_use").map(block => block.id));
  }
  if (pending.size) throw new Error("Missing tool results in history");
  return items as ResponseInput;
}

function functionTools(names: (keyof typeof toolInputs)[], profile: Profile): FunctionTool[] {
  return names.map(name => {
    const parameters = z.toJSONSchema(toolInputs[name], { override: context => { delete context.jsonSchema.default; } });
    delete parameters.$schema;
    if (profile.strictTools && parameters.properties) parameters.required = Object.keys(parameters.properties);
    return {
      type: "function", name,
      description: toolDescriptions[name],
      parameters, strict: profile.strictTools,
    };
  });
}

const retryableStatus = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

// Retry-After is either seconds or an HTTP date.
function retryAfterMs(headers: Headers | undefined): number | null {
  const value = headers?.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : null;
}

// One transport rule for every model call: the exact endpoint, no redirects, no SDK retries.
export function responsesClient(rawOptions: ResponsesOptions) {
  const options = responsesOptionsSchema.parse(rawOptions);
  const profile = resolveProviderProfile(options.provider);
  const transport = rawOptions.fetch ?? globalThis.fetch;
  // The caller's signal carries the lease deadline. The SDK timeout only has to stay above the
  // longest lease (one hour). Retries belong to the durable job queue, not the SDK.
  const client = new OpenAI({
    apiKey: options.apiKey, baseURL: profile.baseURL, maxRetries: 0, timeout: 3_600_000,
    logLevel: "off", fetchOptions: { redirect: "error" },
    organization: null, project: null, adminAPIKey: null, webhookSecret: null,
    fetch: async (url, request) => {
      if (String(url) !== profile.endpoint || request?.method !== "POST") throw new Error("Provider transport rejected an unexpected endpoint");
      return transport(url, {
        ...request, redirect: "error",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${options.apiKey}` },
      });
    },
  });
  return { client, options, profile };
}

// A failed request as the queue's retry rules read it.
export function requestError(error: unknown, provider: string, signal: AbortSignal): Error {
  if (signal.aborted) return new ModelCallError(`${provider} request canceled`, { retryable: true, unbilled: false });
  if (error instanceof SyntaxError) return new Error("Provider returned an invalid Responses payload");
  const failed = error instanceof OpenAI.APIError ? error : undefined;
  const status: number | undefined = failed?.status;
  return new ModelCallError(`${provider} request failed (status ${status ?? "unavailable"})`, status === undefined
    ? { retryable: true, unbilled: false }
    : { retryable: retryableStatus(status), unbilled: true, retryAfterMs: retryAfterMs(failed?.headers) });
}

export function createResponsesModel(rawOptions: ResponsesOptions): ModelProvider {
  const { client, options, profile } = responsesClient(rawOptions);
  const identity: Identity = { provider: profile.provider, endpoint: profile.endpoint, model: options.model };
  return {
    simulated: false,
    async turn(rawInput, signal) {
      if (signal.aborted) throw new ModelCallError(`${profile.provider} request canceled`, { retryable: true, unbilled: true });
      const input = modelInputSchema.parse(rawInput);
      const prepared = prepareContext(input);
      const { taskInstruction, renderEvidence } = prepared;
      const buildBody = (context: Context): ResponseCreateParamsNonStreaming => {
        return {
          model: options.model, max_output_tokens: input.maxOutputTokens, stream: false,
          instructions: `${instructions}\nCurrent task instruction:\n${taskInstruction}`,
          input: [
            ...(context.summary ? [{ role: "user" as const, content: `Earlier context, summarized:\n${context.summary}` }] : []),
            ...(context.history.length ? historyItems(context.history, identity) : [{ role: "user" as const, content: taskInstruction }]),
            { role: "user" as const, content: renderEvidence(context) },
          ],
          tools: functionTools(input.tools, profile), tool_choice: input.tools.length ? "auto" : "none",
          ...(profile.storeParameter ? { store: false } : {}),
          ...(profile.encryptedReasoning ? { include: ["reasoning.encrypted_content"] } : {}),
          ...(profile.serialToolParameter ? { parallel_tool_calls: false } : {}),
          ...(profile.promptCacheKey ? { prompt_cache_key: input.task.id } : {}),
        };
      };
      const { body, trimmed, droppedEntries, summary } = fitRequest(prepared.context, new Set(input.linkedSourceIds), buildBody, options.maxRequestBytes);
      const compaction = droppedEntries && summary ? { entries: (input.task.compaction?.entries ?? 0) + droppedEntries, summary } : undefined;
      let rawResponse: unknown;
      try { rawResponse = await client.responses.create(body, { signal }); }
      catch (error) { throw requestError(error, profile.provider, signal); }
      const parsed = responseSchema.safeParse(rawResponse);
      if (!parsed.success) throw new Error("Provider returned an invalid Responses payload");
      const response = parsed.data;
      if (Buffer.byteLength(JSON.stringify(response.output)) > 100_000) throw new Error("Provider output exceeds byte limit");
      const cached = response.usage.input_tokens_details?.cached_tokens ?? 0;
      const cachedInputReported = typeof response.usage.input_tokens_details?.cached_tokens === "number";
      const reasoning = response.usage.output_tokens_details?.reasoning_tokens ?? 0;
      if (cached > response.usage.input_tokens || reasoning > response.usage.output_tokens) throw new Error("Provider returned inconsistent token usage");
      const incomplete = response.status !== "completed" || response.output.some(item => item.status !== undefined && item.status !== "completed");
      const refusal = response.output.some(item => item.type === "message" && item.content.some(part => part.type === "refusal"));
      const content = incomplete || refusal ? blocks(response.output.filter(item => item.type === "message")) : blocks(response.output);
      const text = content.filter(block => block.type === "text").map(block => block.text).join("\n");
      const calls = content.filter(block => block.type === "tool_use");
      if (calls.length > 1) throw new Error("Provider returned parallel tool calls");
      if (calls.some(call => !input.tools.includes(call.name as keyof typeof toolInputs))) throw new Error("Provider requested an unavailable tool");
      if (calls.some(call => input.history.some(entry => entry.content.some(block => block.type === "tool_use" && block.id === call.id)))) throw new Error("Provider reused a function call ID");
      if (calls.length && text.startsWith("Needs input:")) throw new Error("Provider requested a tool while asking for user input");
      let outcome: Turn["outcome"] = incomplete || refusal ? "incomplete" : calls.length ? "tools" : text.startsWith("Needs input:") ? "needs_input" : "complete";
      const limitations = contextLimitations(input, prepared, trimmed);
      if (incomplete || refusal) limitations.push(`Provider ${refusal ? "refused" : "did not complete"} the response; work is incomplete.`);
      if (!profile.serialToolParameter) limitations.push(serialToolLimitation);
      if (!content.length && outcome === "complete") { outcome = "incomplete"; limitations.push("Provider returned no answer or tool call."); }
      const costMicros = Math.ceil((response.usage.input_tokens - cached) * options.inputUsdPerMillion + cached * options.cachedInputUsdPerMillion + response.usage.output_tokens * options.outputUsdPerMillion);
      return turnSchema.parse({
        message: {
          role: "assistant", content,
          ...(!incomplete && !refusal && content.length ? { providerState: { protocol: "responses", ...identity, items: response.output } } : {}),
        },
        outcome, sourceIds: citedSourceIds(text, input.sources.map(source => source.id)), limitations,
        ...(compaction ? { compaction } : {}),
        usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens, cachedInputTokens: cached, cachedInputReported, reasoningOutputTokens: reasoning, costMicros, simulated: false, pricingRevision: `configured:${profile.provider}:${options.model}:${options.inputUsdPerMillion}:${options.cachedInputUsdPerMillion}:${options.outputUsdPerMillion}` },
        requestId: response.id,
      });
    },
  };
}
