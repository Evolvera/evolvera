import { mergeReportedUsage, GATEWAY_INFERENCE_UNREPORTED_USAGE, type GatewayInferenceUsageInfo } from "./inference-state.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordField(record: unknown, key: string): unknown {
  return isRecord(record) ? record[key] : undefined;
}

export interface GatewayJsonScanState {
  usageReported: boolean;
  reportedUsage: GatewayInferenceUsageInfo;
  terminalEventSeen: boolean;
  protocolError?: { code?: string; message?: string };
  responseId?: string;
  eventCount: number;
}

export function createJsonScanState(): GatewayJsonScanState {
  return { usageReported: false, reportedUsage: GATEWAY_INFERENCE_UNREPORTED_USAGE, terminalEventSeen: false, eventCount: 0 };
}

function applyUsage(state: GatewayJsonScanState, patch: Partial<GatewayInferenceUsageInfo>): void {
  const merged = mergeReportedUsage(state.reportedUsage, patch);
  state.reportedUsage = merged;
  state.usageReported = merged.reported;
}

export function anthropicUsageFrom(value: unknown): Partial<GatewayInferenceUsageInfo> {
  if (!isRecord(value)) return {};
  const patch: Record<string, number> = {};
  const input = finiteNumber(value.input_tokens);
  const output = finiteNumber(value.output_tokens);
  const cacheRead = finiteNumber(value.cache_read_input_tokens);
  const cacheWrite = finiteNumber(value.cache_creation_input_tokens);
  const cacheWrite1h = finiteNumber(recordField(value.cache_creation, "ephemeral_1h_input_tokens"));
  const reasoning = finiteNumber(recordField(value.output_tokens_details, "thinking_tokens"));
  if (input !== undefined) patch.input = input;
  if (output !== undefined) patch.output = output;
  if (cacheRead !== undefined) patch.cacheRead = cacheRead;
  if (cacheWrite !== undefined) patch.cacheWrite = cacheWrite;
  if (cacheWrite1h !== undefined) patch.cacheWrite1h = cacheWrite1h;
  if (reasoning !== undefined) patch.reasoning = reasoning;
  return patch;
}

export function responsesUsageFrom(value: unknown): Partial<GatewayInferenceUsageInfo> {
  if (!isRecord(value)) return {};
  const inputTokens = finiteNumber(value.input_tokens);
  const outputTokens = finiteNumber(value.output_tokens);
  const cached = finiteNumber(recordField(value.input_tokens_details, "cached_tokens"));
  const cacheWrite = finiteNumber(recordField(value.input_tokens_details, "cache_write_tokens"));
  const reasoning = finiteNumber(recordField(value.output_tokens_details, "reasoning_tokens"));
  const total = finiteNumber(value.total_tokens);
  const patch: Record<string, number> = {};
  if (inputTokens !== undefined || cached !== undefined || cacheWrite !== undefined) {
    patch.input = Math.max(0, (inputTokens ?? 0) - (cached ?? 0) - (cacheWrite ?? 0));
    patch.cacheRead = cached ?? 0;
    if (cacheWrite !== undefined) patch.cacheWrite = cacheWrite;
  }
  if (outputTokens !== undefined) patch.output = outputTokens;
  if (reasoning !== undefined) patch.reasoning = reasoning;
  if (total !== undefined) patch.totalTokens = total;
  return patch;
}

export function completionsUsageFrom(value: unknown): Partial<GatewayInferenceUsageInfo> {
  if (!isRecord(value)) return {};
  const promptTokens = finiteNumber(value.prompt_tokens);
  const completionTokens = finiteNumber(value.completion_tokens);
  const details = value.prompt_tokens_details;
  const cached = finiteNumber(recordField(details, "cached_tokens"))
    ?? finiteNumber(value.prompt_cache_hit_tokens)
    ?? finiteNumber(value.cached_tokens);
  const cacheWrite = finiteNumber(recordField(details, "cache_write_tokens"));
  const reasoning = finiteNumber(recordField(value.completion_tokens_details, "reasoning_tokens"));
  const patch: Record<string, number> = {};
  if (promptTokens !== undefined || cached !== undefined || cacheWrite !== undefined) {
    patch.input = Math.max(0, (promptTokens ?? 0) - (cached ?? 0) - (cacheWrite ?? 0));
    patch.cacheRead = cached ?? 0;
    if (cacheWrite !== undefined) patch.cacheWrite = cacheWrite;
  }
  if (completionTokens !== undefined) patch.output = completionTokens;
  if (reasoning !== undefined) patch.reasoning = reasoning;
  const total = finiteNumber(value.total_tokens);
  if (total !== undefined) patch.totalTokens = total;
  return patch;
}

function anthropicUsagePayload(usage: unknown): JsonRecord {
  if (!isRecord(usage)) return {};
  const payload: JsonRecord = {};
  if (usage.input_tokens !== undefined && usage.input_tokens !== null) payload.input_tokens = usage.input_tokens;
  if (usage.output_tokens !== undefined && usage.output_tokens !== null) payload.output_tokens = usage.output_tokens;
  if (usage.cache_read_input_tokens !== undefined && usage.cache_read_input_tokens !== null) payload.cache_read_input_tokens = usage.cache_read_input_tokens;
  if (usage.cache_creation_input_tokens !== undefined && usage.cache_creation_input_tokens !== null) payload.cache_creation_input_tokens = usage.cache_creation_input_tokens;
  const cacheCreation = recordField(usage, "cache_creation");
  const ephemeral = finiteNumber(recordField(cacheCreation, "ephemeral_1h_input_tokens"));
  if (ephemeral !== undefined) payload.cache_creation = { ephemeral_1h_input_tokens: ephemeral };
  const thinking = finiteNumber(recordField(recordField(usage, "output_tokens_details"), "thinking_tokens"));
  if (thinking !== undefined) payload.output_tokens_details = { thinking_tokens: thinking };
  return payload;
}

function anthropicEvent(name: string, data: JsonRecord): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function responsesEvent(data: JsonRecord): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function textOfParts(parts: unknown, kind: "summary" | "content"): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => {
      if (!isRecord(part)) return "";
      if (kind === "summary") return typeof part.text === "string" ? part.text : "";
      return typeof part.text === "string" ? part.text : typeof part.refusal === "string" ? part.refusal : "";
    })
    .join(kind === "summary" ? "\n\n" : "");
}

export function extractGatewayJsonError(value: unknown): { code?: string; message?: string } | undefined {
  if (!isRecord(value)) return undefined;
  const error = value.error;
  if (isRecord(error)) {
    return {
      ...(typeof error.code === "string" ? { code: error.code } : typeof error.type === "string" ? { code: error.type } : {}),
      ...(typeof error.message === "string" ? { message: error.message } : {}),
    };
  }
  if (typeof error === "string" && error) return { message: error };
  if (value.type === "error") {
    return {
      ...(typeof value.code === "string" ? { code: value.code } : {}),
      ...(typeof value.message === "string" ? { message: value.message } : {}),
    };
  }
  return undefined;
}

export function synthesizeGatewayJsonErrorEvent(api: string, error: { code?: string; message?: string }): string {
  const code = error.code ?? "error";
  const message = error.message ?? "Gateway returned an error after HTTP 200.";
  if (api === "anthropic-messages") {
    return anthropicEvent("error", { type: "error", error: { type: code, message } });
  }
  if (api === "openai-responses") {
    return responsesEvent({ type: "error", code, message });
  }
  return `data: ${JSON.stringify({ error: { message, type: code, code } })}\n\n`;
}

function synthesizeAnthropicMessage(state: GatewayJsonScanState, value: JsonRecord, routeModel: string): string {
  if (value.type !== "message" && !Array.isArray(value.content)) throw new Error("Gateway Messages response is missing message fields.");
  const content = value.content === undefined ? [] : value.content;
  if (!Array.isArray(content)) throw new Error("Gateway Messages response content is not an array.");
  const usage = anthropicUsagePayload(value.usage);
  applyUsage(state, anthropicUsageFrom(value.usage));
  if (typeof value.id === "string") state.responseId = value.id;
  const chunks: string[] = [];
  const messageId = typeof value.id === "string" && value.id ? value.id : "gateway-message";
  const model = typeof value.model === "string" && value.model ? value.model : routeModel;
  chunks.push(anthropicEvent("message_start", {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  }));
  let hasToolUse = false;
  let index = 0;
  for (const block of content) {
    if (!isRecord(block)) throw new Error("Gateway Messages response content block is not an object.");
    const blockIndex = index++;
    if (block.type === "text") {
      const text = typeof block.text === "string" ? block.text : "";
      chunks.push(anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } }));
      if (text) chunks.push(anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text } }));
      chunks.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    } else if (block.type === "thinking") {
      const thinking = typeof block.thinking === "string" ? block.thinking : "";
      const signature = typeof block.signature === "string" ? block.signature : "";
      chunks.push(anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "", signature: "" } }));
      if (thinking) chunks.push(anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking } }));
      if (signature) chunks.push(anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "signature_delta", signature } }));
      chunks.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    } else if (block.type === "redacted_thinking") {
      const data = typeof block.data === "string" ? block.data : "";
      chunks.push(anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "redacted_thinking", data } }));
      chunks.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    } else if (block.type === "tool_use") {
      hasToolUse = true;
      const id = typeof block.id === "string" && block.id ? block.id : `gateway_tool_${blockIndex}`;
      const name = typeof block.name === "string" ? block.name : "";
      const input = isRecord(block.input) ? block.input : {};
      chunks.push(anthropicEvent("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "tool_use", id, name, input: {} } }));
      chunks.push(anthropicEvent("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }));
      chunks.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    }
  }
  const stopReason = typeof value.stop_reason === "string" && value.stop_reason
    ? value.stop_reason
    : hasToolUse ? "tool_use" : "end_turn";
  chunks.push(anthropicEvent("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: value.stop_sequence ?? null },
    usage,
  }));
  chunks.push(anthropicEvent("message_stop", { type: "message_stop" }));
  state.terminalEventSeen = true;
  state.eventCount += chunks.length;
  return chunks.join("");
}

function synthesizeOpenAIResponses(state: GatewayJsonScanState, value: JsonRecord, routeModel: string): string {
  if (typeof value.status !== "string" && !Array.isArray(value.output) && value.object !== "response") {
    throw new Error("Gateway Responses payload is missing response fields.");
  }
  const output = value.output === undefined ? [] : value.output;
  if (!Array.isArray(output)) throw new Error("Gateway Responses payload output is not an array.");
  if (typeof value.id === "string") state.responseId = value.id;
  applyUsage(state, responsesUsageFrom(value.usage));
  const chunks: string[] = [];
  chunks.push(responsesEvent({ type: "response.created", response: { id: typeof value.id === "string" && value.id ? value.id : "gateway-response" } }));
  let outputIndex = 0;
  for (const item of output) {
    if (!isRecord(item)) throw new Error("Gateway Responses payload output item is not an object.");
    const index = outputIndex++;
    if (item.type === "reasoning") {
      chunks.push(responsesEvent({ type: "response.output_item.added", output_index: index, item }));
      const summaryText = textOfParts(item.summary, "summary");
      const contentText = textOfParts(item.content, "content");
      if (summaryText) chunks.push(responsesEvent({ type: "response.reasoning_summary_text.delta", output_index: index, delta: summaryText }));
      else if (contentText) chunks.push(responsesEvent({ type: "response.reasoning_text.delta", output_index: index, delta: contentText }));
      chunks.push(responsesEvent({ type: "response.output_item.done", output_index: index, item }));
    } else if (item.type === "message") {
      chunks.push(responsesEvent({ type: "response.output_item.added", output_index: index, item }));
      const text = textOfParts(item.content, "content");
      if (text) chunks.push(responsesEvent({ type: "response.output_text.delta", output_index: index, delta: text }));
      chunks.push(responsesEvent({ type: "response.output_item.done", output_index: index, item }));
    } else if (item.type === "function_call") {
      const argumentsText = typeof item.arguments === "string" && item.arguments.trim() !== ""
        ? item.arguments
        : JSON.stringify(item.arguments && isRecord(item.arguments) ? item.arguments : {});
      chunks.push(responsesEvent({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } }));
      chunks.push(responsesEvent({ type: "response.function_call_arguments.delta", output_index: index, delta: argumentsText }));
      chunks.push(responsesEvent({ type: "response.output_item.done", output_index: index, item: { ...item, arguments: argumentsText } }));
    } else if (item.type === "custom_tool_call") {
      const input = typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "");
      chunks.push(responsesEvent({ type: "response.output_item.added", output_index: index, item: { ...item, input } }));
      chunks.push(responsesEvent({ type: "response.output_item.done", output_index: index, item: { ...item, input } }));
    }
  }
  const status = typeof value.status === "string" && value.status ? value.status : "completed";
  const response = { ...value, model: typeof value.model === "string" && value.model ? value.model : routeModel, output: Array.isArray(value.output) ? value.output : [] };
  if (status === "failed" || status === "cancelled") {
    state.terminalEventSeen = true;
    const error = isRecord(value.error) ? value.error : undefined;
    state.protocolError = {
      ...(typeof error?.code === "string" ? { code: error.code } : typeof error?.type === "string" ? { code: error.type } : { code: status }),
      ...(typeof error?.message === "string" ? { message: error.message } : { message: `Gateway Responses status ${status}.` }),
    };
    chunks.push(responsesEvent({ type: "response.failed", response }));
  } else if (status === "incomplete") {
    state.terminalEventSeen = true;
    chunks.push(responsesEvent({ type: "response.incomplete", response }));
  } else {
    state.terminalEventSeen = true;
    chunks.push(responsesEvent({ type: "response.completed", response }));
  }
  state.eventCount += chunks.length;
  return chunks.join("");
}

function synthesizeOpenAICompletions(state: GatewayJsonScanState, value: JsonRecord, routeModel: string): string {
  const choices = value.choices;
  if (!Array.isArray(choices)) throw new Error("Gateway Chat Completions payload choices is not an array.");
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first.message) ? first.message : isRecord(first.delta) ? first.delta : {};
  if (typeof value.id === "string") state.responseId = value.id;
  applyUsage(state, completionsUsageFrom(value.usage));
  const model = typeof value.model === "string" && value.model ? value.model : routeModel;
  const id = typeof value.id === "string" && value.id ? value.id : "gateway-completion";
  const content = typeof message.content === "string" ? message.content : undefined;
  const reasoning = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string" ? message.reasoning : undefined;
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : undefined;
  const delta: JsonRecord = { role: "assistant" };
  if (reasoning) delta.reasoning_content = reasoning;
  if (content !== undefined) delta.content = content;
  if (toolCalls && toolCalls.length > 0) {
    delta.tool_calls = toolCalls.map((call, index) => {
      const record = isRecord(call) ? call : {};
      const fn = isRecord(record.function) ? record.function : {};
      const args = typeof fn.arguments === "string" && fn.arguments.trim() !== ""
        ? fn.arguments
        : JSON.stringify(fn.arguments && isRecord(fn.arguments) ? fn.arguments : {});
      return {
        index,
        ...(typeof record.id === "string" && record.id ? { id: record.id } : {}),
        type: typeof record.type === "string" ? record.type : "function",
        function: { name: typeof fn.name === "string" ? fn.name : "", arguments: args },
      };
    });
  }
  const chunks: string[] = [];
  chunks.push(responsesEvent({ id, object: "chat.completion.chunk", created: finiteNumber(value.created) ?? 0, model, choices: [{ index: 0, delta, finish_reason: null }] }));
  const finishReason = typeof first.finish_reason === "string" && first.finish_reason
    ? first.finish_reason
    : toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop";
  chunks.push(responsesEvent({ id, object: "chat.completion.chunk", created: finiteNumber(value.created) ?? 0, model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }));
  if (isRecord(value.usage) && state.usageReported) {
    chunks.push(responsesEvent({ id, object: "chat.completion.chunk", created: finiteNumber(value.created) ?? 0, model, choices: [], usage: value.usage }));
  }
  state.terminalEventSeen = true;
  state.eventCount += chunks.length;
  chunks.push("data: [DONE]\n\n");
  return chunks.join("");
}

export function synthesizeGatewayJsonResponse(api: string, value: unknown, routeModel: string): { sse: string; state: GatewayJsonScanState } {
  if (!isRecord(value)) throw new Error("Gateway inference JSON response is not an object.");
  const state = createJsonScanState();
  let sse: string;
  if (api === "anthropic-messages") sse = synthesizeAnthropicMessage(state, value, routeModel);
  else if (api === "openai-responses") sse = synthesizeOpenAIResponses(state, value, routeModel);
  else if (api === "openai-completions") sse = synthesizeOpenAICompletions(state, value, routeModel);
  else throw new Error("Gateway operation has no certified JSON response adapter.");
  return { sse, state };
}
