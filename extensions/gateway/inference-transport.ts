import type { GatewayError } from "./client.js";
import {
  mergeReportedUsage,
  GATEWAY_INFERENCE_UNREPORTED_USAGE,
  type GatewayInferenceDiagnostic,
  type GatewayInferenceLimits,
  type GatewayInferenceRecoveryDecision,
  type GatewayInferenceRecoveryInfo,
  type GatewayInferenceRouteRef,
  type GatewayInferenceUsageInfo,
} from "./inference-state.js";
import { anthropicUsageFrom, completionsUsageFrom, responsesUsageFrom } from "./inference-json.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface GatewayStreamTrace {
  cursor?: string;
  eventCount: number;
  usageReported: boolean;
  reportedUsage: GatewayInferenceUsageInfo;
  terminalEventSeen: boolean;
  protocolError?: { code?: string; message?: string };
  responseId?: string;
  limitFailure?: { code: string; message: string };
  bytes: number;
  eof: boolean;
  reconnects: number;
  responseItems: { item: unknown; index?: number }[];
  terminalOutput?: unknown[];
  deadlineExceeded: boolean;
}

export function createStreamTrace(): GatewayStreamTrace {
  return {
    eventCount: 0,
    usageReported: false,
    reportedUsage: GATEWAY_INFERENCE_UNREPORTED_USAGE,
    terminalEventSeen: false,
    bytes: 0,
    eof: false,
    reconnects: 0,
    responseItems: [],
    deadlineExceeded: false,
  };
}

export function applyTraceUsage(trace: GatewayStreamTrace, patch: Partial<GatewayInferenceUsageInfo>): void {
  const merged = mergeReportedUsage(trace.reportedUsage, patch);
  trace.reportedUsage = merged;
  trace.usageReported = merged.reported;
}

interface LimitExceeded {
  code: string;
  message: string;
}

function limitError(code: string, message: string): Error & { gatewayLimit: LimitExceeded } {
  const error = new Error(message) as Error & { gatewayLimit: LimitExceeded };
  error.gatewayLimit = { code, message };
  return error;
}

export function sniffGatewayFrame(trace: GatewayStreamTrace, api: string, eventName: string | undefined, data: string): void {
  if (data === "[DONE]") {
    if (api === "openai-completions") trace.terminalEventSeen = true;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  if (api === "anthropic-messages") {
    const type = typeof parsed.type === "string" ? parsed.type : eventName;
    if (type === "error" || eventName === "error") {
      const error = isRecord(parsed.error) ? parsed.error : undefined;
      trace.protocolError = {
        ...(typeof error?.type === "string" ? { code: error.type } : {}),
        ...(typeof error?.message === "string" ? { message: error.message } : {}),
      };
      return;
    }
    if (type === "message_start") {
      const message = isRecord(parsed.message) ? parsed.message : undefined;
      if (typeof message?.id === "string") trace.responseId = message.id;
      applyTraceUsage(trace, anthropicUsageFrom(message?.usage));
    } else if (type === "message_delta") {
      applyTraceUsage(trace, anthropicUsageFrom(parsed.usage));
    } else if (type === "message_stop") {
      trace.terminalEventSeen = true;
    }
    return;
  }
  if (api === "openai-responses") {
    const type = typeof parsed.type === "string" ? parsed.type : eventName;
    if (typeof parsed.sequence_number === "number" && Number.isSafeInteger(parsed.sequence_number) && parsed.sequence_number >= 0) {
      trace.cursor = String(parsed.sequence_number);
    }
    if (type === "error") {
      if (parsed.code === "reasoning_deadline_exceeded") trace.deadlineExceeded = true;
      trace.protocolError = {
        ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
        ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
      };
    } else if (type === "response.created") {
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
    } else if (type === "response.output_item.done") {
      if (isRecord(parsed.item)) {
        trace.responseItems.push({
          item: parsed.item,
          ...(typeof parsed.output_index === "number" && Number.isSafeInteger(parsed.output_index) && parsed.output_index >= 0
            ? { index: parsed.output_index }
            : {}),
        });
      }
    } else if (type === "response.completed" || type === "response.incomplete") {
      trace.terminalEventSeen = true;
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
      if (response && Array.isArray(response.output)) trace.terminalOutput = response.output;
      if (response && isRecord(response.usage)) applyTraceUsage(trace, responsesUsageFrom(response.usage));
      if (type === "response.incomplete") {
        const details = isRecord(response?.incomplete_details) ? response.incomplete_details : undefined;
        if (details?.reason === "reasoning_deadline_exceeded") trace.deadlineExceeded = true;
      }
    } else if (type === "response.failed") {
      trace.terminalEventSeen = true;
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
      if (response && Array.isArray(response.output)) trace.terminalOutput = response.output;
      const error = isRecord(response?.error) ? response.error : undefined;
      const details = isRecord(response?.incomplete_details) ? response.incomplete_details : undefined;
      if (error?.code === "reasoning_deadline_exceeded" || details?.reason === "reasoning_deadline_exceeded") trace.deadlineExceeded = true;
      trace.protocolError = {
        ...(typeof error?.code === "string" ? { code: error.code } : typeof response?.status === "string" ? { code: response.status } : {}),
        ...(typeof error?.message === "string"
          ? { message: error.message }
          : typeof details?.reason === "string" ? { message: `incomplete: ${details.reason}` } : {}),
      };
    }
    return;
  }
  if (api === "openai-completions") {
    if (isRecord(parsed.error) && !Array.isArray(parsed.choices)) {
      const error = parsed.error;
      trace.protocolError = {
        ...(typeof error.code === "string" ? { code: error.code } : typeof error.type === "string" ? { code: error.type } : {}),
        ...(typeof error.message === "string" ? { message: error.message } : {}),
      };
      return;
    }
    if (isRecord(parsed.usage)) applyTraceUsage(trace, completionsUsageFrom(parsed.usage));
    const choices = Array.isArray(parsed.choices) ? parsed.choices : undefined;
    const choice = choices && isRecord(choices[0]) ? choices[0] : undefined;
    if (choice && typeof choice.finish_reason === "string" && choice.finish_reason) trace.terminalEventSeen = true;
  }
}

export interface GatewayStreamMonitorOptions {
  api: string;
  limits: GatewayInferenceLimits;
  signal?: AbortSignal;
  trace: GatewayStreamTrace;
  onUpdate?: () => void;
  reconnect?: (trace: GatewayStreamTrace) => Promise<ReadableStream<Uint8Array> | undefined>;
  maxReconnects?: number;
}

function consumeLine(text: string, final: boolean): { line: string; rest: string } | null {
  let newline = text.indexOf("\n");
  let carriage = text.indexOf("\r");
  let index = -1;
  if (newline === -1) index = carriage;
  else if (carriage === -1) index = newline;
  else index = Math.min(newline, carriage);
  if (index === -1) return null;
  if (text[index] === "\r" && index === text.length - 1 && !final) return null;
  let next = index + 1;
  if (text[index] === "\r" && text[next] === "\n") next += 1;
  return { line: text.slice(0, index), rest: text.slice(next) };
}

function gatewayFrameIdentity(id: string | undefined, data: string): string | undefined {
  if (id) return `id:${id}`;
  if (!data || data === "[DONE]") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (typeof parsed.sequence_number === "number" && Number.isSafeInteger(parsed.sequence_number) && parsed.sequence_number >= 0) {
    return `seq:${parsed.sequence_number}`;
  }
  if (typeof parsed.id === "string" && parsed.id && (parsed.type === "response.created" || parsed.type === "message_start")) {
    return `evt:${parsed.type}:${parsed.id}`;
  }
  return undefined;
}

export function monitorGatewayStream(upstream: ReadableStream<Uint8Array>, options: GatewayStreamMonitorOptions): ReadableStream<Uint8Array> {
  const { api, limits, signal, trace } = options;
  let reader = upstream.getReader();
  let decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let frameBytes = 0;
  let frameEvent: string | undefined;
  let frameId: string | undefined;
  let frameLines: string[] = [];
  let rawLines: string[] = [];
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const outQueue: Uint8Array[] = [];
  const seenFrames = new Set<string>();
  const maxReconnects = Number.isSafeInteger(options.maxReconnects) && (options.maxReconnects ?? -1) >= 0 ? options.maxReconnects! : 4;

  const cleanup = () => {
    closed = true;
    signal?.removeEventListener("abort", onAbort);
  };
  const abortError = () => {
    const error = new Error("Gateway stream was aborted.");
    error.name = "AbortError";
    return error;
  };
  const onAbort = () => {
    if (closed) return;
    cleanup();
    void reader.cancel().catch(() => undefined);
    try {
      controllerRef?.error(abortError());
    } catch {
      // The consumer already closed the stream.
    }
  };

  const resetFrame = () => {
    buffer = "";
    decoder = new TextDecoder();
    frameBytes = 0;
    frameEvent = undefined;
    frameId = undefined;
    frameLines = [];
    rawLines = [];
  };

  const tryReconnect = async (): Promise<boolean> => {
    const reconnect = options.reconnect;
    if (!reconnect || closed || signal?.aborted) return false;
    if (trace.terminalEventSeen || trace.limitFailure || trace.protocolError) return false;
    if (trace.reconnects >= maxReconnects) return false;
    resetFrame();
    void reader.cancel().catch(() => undefined);
    let next: ReadableStream<Uint8Array> | undefined;
    try {
      next = await reconnect(trace);
    } catch {
      next = undefined;
    }
    if (closed) {
      void next?.cancel().catch(() => undefined);
      return false;
    }
    if (!next) return false;
    trace.reconnects += 1;
    reader = next.getReader();
    return true;
  };

  const flushFrame = () => {
    const pendingId = frameId;
    const hasContent = frameEvent !== undefined || frameLines.length > 0;
    const data = frameLines.join("\n");
    const eventName = frameEvent;
    const raw = rawLines;
    frameId = undefined;
    frameEvent = undefined;
    frameLines = [];
    rawLines = [];
    frameBytes = 0;
    const identity = hasContent ? gatewayFrameIdentity(pendingId, data) : undefined;
    if (identity && seenFrames.has(identity)) return;
    if (pendingId !== undefined && pendingId !== "") trace.cursor = pendingId;
    if (!hasContent) {
      if (raw.length === 0) outQueue.push(encoder.encode("\n"));
      return;
    }
    if (identity) seenFrames.add(identity);
    trace.eventCount += 1;
    if (trace.eventCount > limits.maxEvents) {
      throw limitError("event_count_exceeded", `Gateway stream exceeded the maximum of ${limits.maxEvents} events.`);
    }
    sniffGatewayFrame(trace, api, eventName, data);
    let text: string;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      parsed = undefined;
    }
    if (api === "anthropic-messages" && isRecord(parsed) && parsed.type === "message_start" && isRecord(parsed.message) && !isRecord(parsed.message.usage)) {
      const rewritten = { ...parsed, message: { ...parsed.message, usage: {} } };
      text = `event: message_start\ndata: ${JSON.stringify(rewritten)}\n\n`;
    } else {
      text = `${raw.join("\n")}\n\n`;
    }
    outQueue.push(encoder.encode(text));
    options.onUpdate?.();
  };

  const handleLine = (line: string) => {
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    frameBytes += bytes;
    if (frameBytes > limits.maxEventBytes) {
      throw limitError("event_too_large", `Gateway stream event exceeded the maximum of ${limits.maxEventBytes} bytes.`);
    }
    if (line === "") {
      flushFrame();
      return;
    }
    rawLines.push(line);
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") frameEvent = value;
    else if (field === "data") frameLines.push(value);
    else if (field === "id") frameId = value;
  };

  const processBuffer = (final: boolean) => {
    for (;;) {
      const consumed = consumeLine(buffer, final);
      if (!consumed) break;
      buffer = consumed.rest;
      handleLine(consumed.line);
    }
    if (buffer.length > limits.maxEventBytes) {
      throw limitError("event_too_large", `Gateway stream event exceeded the maximum of ${limits.maxEventBytes} bytes.`);
    }
  };

  const drainQueue = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    while (outQueue.length > 0) {
      const chunk = outQueue.shift()!;
      controller.enqueue(chunk);
    }
  };

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    buffer += decoder.decode();
    processBuffer(true);
    if (buffer.length > 0) {
      handleLine(buffer);
      buffer = "";
    }
    flushFrame();
    trace.eof = true;
    cleanup();
    drainQueue(controller);
    controller.close();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      if (closed) return;
      try {
        while (outQueue.length === 0) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (closed) return;
            const limit = (error as { gatewayLimit?: LimitExceeded }).gatewayLimit;
            if (limit) {
              trace.limitFailure = limit;
              throw error;
            }
            if (await tryReconnect()) continue;
            if (closed) return;
            throw error;
          }
          if (closed) return;
          if (chunk.done) {
            if (await tryReconnect()) continue;
            if (closed) return;
            finish(controller);
            return;
          }
          const value = chunk.value;
          if (!value || value.byteLength === 0) continue;
          trace.bytes += value.byteLength;
          if (trace.bytes > limits.maxResponseBytes) {
            throw limitError("response_too_large", `Gateway response exceeded the maximum of ${limits.maxResponseBytes} bytes.`);
          }
          buffer += decoder.decode(value, { stream: true });
          processBuffer(false);
        }
        drainQueue(controller);
      } catch (error) {
        if (closed) return;
        cleanup();
        const limit = (error as { gatewayLimit?: LimitExceeded }).gatewayLimit;
        if (limit) trace.limitFailure = limit;
        void reader.cancel().catch(() => undefined);
        try {
          controller.error(error);
        } catch {
          // The consumer already closed the stream.
        }
      }
    },
    cancel() {
      cleanup();
      return reader.cancel().catch(() => undefined);
    },
  });
}

export async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  const abortListener = () => cancel();
  signal?.addEventListener("abort", abortListener, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        cancel();
        throw new Error(`Gateway response exceeded the maximum of ${maxBytes} bytes.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    signal?.removeEventListener("abort", abortListener);
    reader.releaseLock();
  }
}

export interface GatewayFailureContext {
  requestId: string;
  logicalId?: string;
  cursor?: string;
  idempotencyKey?: string;
  route: GatewayInferenceRouteRef;
  usage: GatewayInferenceUsageInfo;
}

export interface GatewayFailureDescription {
  message: string;
  diagnostic: GatewayInferenceDiagnostic;
}

export function sanitizeGatewayText(value: string | undefined, max = 400): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > max ? `${normalized.slice(0, max)}... [truncated]` : normalized;
}

function recovery(retryable: boolean, decision: GatewayInferenceRecoveryDecision, reason: string): GatewayInferenceRecoveryInfo {
  return { retryable, automatic: false, decision, reason };
}

export const GATEWAY_RETRYABLE_TEXT_PATTERNS: readonly RegExp[] = Object.freeze([
  /overloaded/i,
  /server_busy/i,
  /servers are currently busy/i,
  /currently experiencing high demand/i,
  /model is at capacity/i,
  /rate.?limit/i,
  /too many requests/i,
  /(?<![a-z0-9])(?:429|500|502|503|504|520|524)(?![a-z0-9])/i,
  /service.?(?:is.?)?(?:temporarily.?)?unavailable/i,
  /server.?error/i,
  /internal.?error/i,
  /provider.?returned.?(?:an.?)?error/i,
  /exceeded request buffer limit while retrying upstream/i,
  /unable to forward upstream/i,
  /upstream.?request.?failed/i,
  /upstream_stream_read_error/i,
  /stream was interrupted/i,
  /http\/?2 stream failed/i,
  /network.?error/i,
  /connection.?error/i,
  /connection.?refused/i,
  /connection.?lost/i,
  /other side closed/i,
  /fetch failed/i,
  /request to \S+ failed, reason:/i,
  /getaddrinfo/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /upstream.?connect/i,
  /reset before headers/i,
  /socket hang up/i,
  /socket connection was closed/i,
  /timed? out/i,
  /timeout/i,
  /terminated/i,
  /websocket.?closed/i,
  /websocket.?error/i,
  /ended without/i,
  /stream ended before message_stop/i,
  /stream ended before a terminal response event/i,
  /http2 request did not get a response/i,
  /stream disconnected before completion/i,
  /pending stream has been canceled/i,
  /retry delay/i,
  /you can retry your request/i,
  /try your request again/i,
  /please retry your request/i,
  /ResourceExhausted/i,
  /subscription_sharing_usage_unavailable/i,
  /subscription_sharing_user_unavailable/i,
]);

const SANITIZER_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/exceeded request buffer limit while retrying upstream/gi, "upstream buffer limit reached"],
  [/subscription_sharing_(?:usage|user)_unavailable/gi, "account capacity constraint"],
  [/provider.?returned.?(?:an.?)?error/gi, "provider failure"],
  [/unable to forward upstream/gi, "upstream relay failed"],
  [/upstream.?request.?failed/gi, "upstream relay failure"],
  [/upstream_stream_read_error/gi, "upstream relay read failure"],
  [/stream disconnected before completion/gi, "stream stopped early"],
  [/stream was interrupted/gi, "stream stopped early"],
  [/stream ended before a terminal response event/gi, "stream stopped before its terminal outcome"],
  [/stream ended before message_stop/gi, "stream stopped before its terminal marker"],
  [/stream ended before/gi, "stream stopped before"],
  [/http\/?2 stream failed/gi, "http2 stream stopped"],
  [/http2 request did not get a response/gi, "http2 request got no response"],
  [/pending stream has been canceled/gi, "pending stream stopped"],
  [/ended without/gi, "ended before"],
  [/resourceexhausted/gi, "resource constraint"],
  [/servers are currently busy/gi, "capacity constrained"],
  [/currently experiencing high demand/gi, "capacity constrained"],
  [/model is at capacity/gi, "capacity constrained"],
  [/server_busy/gi, "capacity constrained"],
  [/too many requests/gi, "capacity deferral"],
  [/rate[\s_-]?limit(?:ed)?/gi, "capacity limit"],
  [/overloaded/gi, "capacity constrained"],
  [/socket connection was closed/gi, "transport closed"],
  [/socket hang up/gi, "transport closed"],
  [/other side closed/gi, "transport closed"],
  [/reset before headers/gi, "transport reset early"],
  [/connection.?refused/gi, "transport failure"],
  [/connection.?lost/gi, "transport failure"],
  [/connection.?error/gi, "transport failure"],
  [/network.?error/gi, "transport failure"],
  [/fetch failed/gi, "transport failed"],
  [/request to \S+ failed, reason:/gi, "transport failed:"],
  [/getaddrinfo/gi, "name resolution failure"],
  [/ENOTFOUND/gi, "name resolution failure"],
  [/EAI_AGAIN/gi, "name resolution failure"],
  [/upstream.?connect/gi, "upstream link failure"],
  [/websocket.?closed/gi, "websocket stopped early"],
  [/websocket.?error/gi, "websocket failure"],
  [/timed? out/gi, "deadline exceeded"],
  [/timeout/gi, "deadline exceeded"],
  [/terminated/gi, "stopped"],
  [/service.?(?:is.?)?(?:temporarily.?)?unavailable/gi, "dependency not ready"],
  [/unavailable/gi, "not ready"],
  [/server.?error/gi, "server failure"],
  [/internal.?error/gi, "internal failure"],
  [/retry delay/gi, "wait interval"],
  [/you can retry your request/gi, "request may be repeated manually"],
  [/try your request again/gi, "request may be repeated manually"],
  [/please retry your request/gi, "request may be repeated manually"],
  [/(?<![a-z0-9])429(?![a-z0-9])/gi, "4xx"],
  [/(?<![a-z0-9])(?:500|502|503|504|520|524)(?![a-z0-9])/gi, "5xx"],
];

export function sanitizeGatewayErrorText(text: string): string {
  let value = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const previous = value;
    for (const [pattern, replacement] of SANITIZER_REPLACEMENTS) value = value.replace(pattern, replacement);
    if (value === previous) break;
  }
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    value = value.replace(new RegExp(pattern.source, flags), "[detail omitted]");
  }
  return value;
}

const REJECTED_MARKER = "No automatic retry; billing and quota are unchanged by this rejected request.";
const AMBIGUOUS_MARKER = "Billing may already be recorded; no automatic retry (ambiguous outcome). Inspect the request by Idempotency-Key before any new generation.";

export function finalizeGatewayErrorMessage(raw: string, options: { ambiguous?: boolean } = {}): string {
  let body = raw.trim();
  for (const marker of [AMBIGUOUS_MARKER, REJECTED_MARKER, "No automatic retry."]) {
    if (body.endsWith(marker)) body = body.slice(0, -marker.length).trimEnd();
  }
  body = body.replace(/\s*Recovery: inspect the request metadata by Idempotency-Key; do not repeat the POST\.?\s*$/i, "").trimEnd();
  const sanitized = sanitizeGatewayErrorText(body);
  const suffix = options.ambiguous ? AMBIGUOUS_MARKER : REJECTED_MARKER;
  return sanitizeGatewayErrorText(sanitized ? `${sanitized} ${suffix}` : suffix);
}

function requestSuffix(context: GatewayFailureContext): string {
  const logical = context.logicalId ?? context.requestId;
  const parts = [`Request ID: ${logical}.`];
  if (context.idempotencyKey) parts.push(`Idempotency-Key: ${context.idempotencyKey}.`);
  return ` ${parts.join(" ")}`;
}

function causeSuffix(nativeMessage: string | undefined): string {
  const text = sanitizeGatewayText(nativeMessage);
  if (!text) return "";
  return ` Cause: ${text.replace(/[.\s]+$/, "")}.`;
}

export function describeGatewayLocalDenial(
  code: string,
  reason: string,
  context: GatewayFailureContext,
  decision: GatewayInferenceRecoveryDecision = "none",
): GatewayFailureDescription {
  const raw = `Gateway inference denied locally: ${reason} [${code}]. No request was sent.${requestSuffix(context)}`;
  const message = finalizeGatewayErrorMessage(raw, { ambiguous: false });
  return {
    message,
    diagnostic: {
      phase: "local",
      code,
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      retryable: false,
      ambiguous: false,
      recovery: recovery(false, decision, "The request was rejected before any network call."),
      usage: context.usage,
    },
  };
}

export function describeGatewayHttpError(error: GatewayError, context: GatewayFailureContext): GatewayFailureDescription {
  const statusSuffix = error.status !== undefined ? `, HTTP ${error.status}` : "";
  const cause = causeSuffix(error.nativeMessage);
  let raw: string;
  let decision: GatewayInferenceRecoveryDecision;
  let reason: string;
  let ambiguous = false;
  let phase: "pre-stream" | "incomplete" = "pre-stream";
  let diagnosticCode = error.code;
  if (error.nativeCode === "reasoning_deadline_exceeded") {
    ambiguous = true;
    decision = "inspect-by-idempotency-key";
    reason = "The persistent reasoning deadline expired before the turn completed; automatic retry is disabled and no new window was opened.";
    phase = "incomplete";
    diagnosticCode = "reasoning_deadline_exceeded";
    raw = `Gateway response incomplete: the persistent reasoning deadline expired [reasoning_deadline_exceeded${statusSuffix}].${cause}${requestSuffix(context)}`;
  } else switch (error.code) {
    case "budget_exhausted":
      decision = "review-budget";
      reason = "The Gateway budget is exhausted; automatic retry is disabled and retrying cannot succeed until quota changes.";
      raw = `Gateway budget exhausted: out of budget [budget_exhausted${statusSuffix}].`
        + (error.bindingRule ? ` Binding rule: ${error.bindingRule}.` : "")
        + (error.nextRelease ? ` Next release: ${error.nextRelease}.` : "")
        + `${cause}${requestSuffix(context)}`;
      break;
    case "unauthorized":
      decision = "reauthenticate";
      reason = "The device credential was rejected; reauthenticate before sending again.";
      raw = `Gateway rejected the device credential; reauthenticate with /gateway login [unauthorized${statusSuffix}].${cause}${requestSuffix(context)}`;
      break;
    case "forbidden":
      decision = "review-access";
      reason = "The device is not authorized for this operation.";
      raw = `Gateway authorization denied for this route; review Gateway access [forbidden${statusSuffix}].${cause}${requestSuffix(context)}`;
      break;
    case "rate_limited":
      decision = "manual-retry";
      reason = "The Gateway rejected the request before generation; automatic retry is disabled. A manual retry of the same step with the same Idempotency-Key is safe.";
      raw = `Gateway rate limit reached [rate_limited${statusSuffix}].`
        + (error.retryAfter ? ` Retry after ${error.retryAfter}.` : "")
        + (error.nextRelease ? ` Next release: ${error.nextRelease}.` : "")
        + `${cause}${requestSuffix(context)}`;
      break;
    case "unavailable":
      decision = "manual-retry";
      reason = "The Gateway dependency reported itself unavailable before generation; automatic retry is disabled. A manual retry of the same step with the same Idempotency-Key is safe.";
      raw = `Gateway reported an unavailable dependency [unavailable${statusSuffix}].${cause}${requestSuffix(context)}`;
      break;
    case "timeout":
      ambiguous = true;
      decision = "inspect-by-idempotency-key";
      reason = "The request timed out before headers arrived, so generation may already have occurred; automatic retry is disabled.";
      raw = `Gateway request timed out before response headers [timeout].${cause}${requestSuffix(context)}`;
      break;
    case "network":
      ambiguous = true;
      decision = "inspect-by-idempotency-key";
      reason = "The request failed before headers arrived, so generation may already have occurred; automatic retry is disabled.";
      raw = `Gateway request failed before the response started [network]: fetch failed.${cause}${requestSuffix(context)}`;
      break;
    case "cancelled":
      decision = "none";
      reason = "The request was cancelled before completion; automatic retry is disabled.";
      raw = `Gateway request was cancelled [cancelled].${requestSuffix(context)}`;
      break;
    default: {
      ambiguous = error.retryable === true || (error.status !== undefined && (error.status === 408 || error.status >= 500));
      decision = ambiguous ? "inspect-by-idempotency-key" : "no-retry";
      reason = ambiguous
        ? "The Gateway reported a failure that may have happened after generation started; automatic retry is disabled."
        : "The Gateway rejected the request; automatic retry is disabled, fix the cause before any manual retry.";
      raw = `Gateway rejected the inference request: ${error.message} [${error.code}${statusSuffix}].${cause}${requestSuffix(context)}`;
      break;
    }
  }
  return {
    message: finalizeGatewayErrorMessage(raw, { ambiguous }),
    diagnostic: {
      phase,
      code: diagnosticCode,
      ...(error.status !== undefined ? { status: error.status } : {}),
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      ...(error.nativeCode ? { nativeCode: error.nativeCode } : {}),
      ...(sanitizeGatewayText(error.nativeMessage) ? { nativeMessage: sanitizeGatewayText(error.nativeMessage) } : {}),
      ...(error.bindingRule ? { bindingRule: error.bindingRule } : {}),
      ...(error.nextRelease ? { nextRelease: error.nextRelease } : {}),
      ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
      retryable: false,
      ambiguous,
      recovery: recovery(false, decision, reason),
      usage: context.usage,
    },
  };
}

export interface GatewayStreamFailureInput {
  code: string;
  detail: string;
  phase: "stream" | "incomplete";
  status?: number;
  nativeCode?: string;
  nativeMessage?: string;
  context: GatewayFailureContext;
}

export function describeGatewayStreamFailure(input: GatewayStreamFailureInput): GatewayFailureDescription {
  const { context } = input;
  const label = input.phase === "incomplete"
    ? "Gateway response incomplete after HTTP 200"
    : "Gateway stream error after HTTP 200";
  const statusSuffix = input.status !== undefined ? `, HTTP ${input.status}` : "";
  const native = causeSuffix(input.nativeMessage);
  const raw = `${label}: ${input.detail} [${input.code}${statusSuffix}].${native}${requestSuffix(context)}`;
  const reason = input.phase === "incomplete"
    ? "The response stream ended before its terminal event; generation may already have occurred."
    : "The response started after HTTP 200 and then failed; generation may already have occurred.";
  return {
    message: finalizeGatewayErrorMessage(raw, { ambiguous: true }),
    diagnostic: {
      phase: input.phase,
      code: input.code,
      ...(input.status !== undefined ? { status: input.status } : {}),
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      ...(input.nativeCode ? { nativeCode: input.nativeCode } : {}),
      ...(sanitizeGatewayText(input.nativeMessage) ? { nativeMessage: sanitizeGatewayText(input.nativeMessage) } : {}),
      retryable: false,
      ambiguous: true,
      recovery: recovery(false, "inspect-by-idempotency-key", `${reason} Do not repeat the POST; inspect the request by Idempotency-Key before any new generation.`),
      usage: context.usage,
    },
  };
}

export function describeGatewayCancellation(
  cause: "profile" | "user" | "other",
  phase: "pre-stream" | "stream",
  context: GatewayFailureContext,
): GatewayFailureDescription {
  const detail = cause === "profile"
    ? "the Gateway profile changed or logged out"
    : cause === "user" ? "cancelled by the caller" : "the request signal was aborted";
  const ambiguous = phase === "stream";
  const raw = `Gateway inference cancelled before completion: ${detail} [cancelled].${requestSuffix(context)}`;
  return {
    message: finalizeGatewayErrorMessage(raw, { ambiguous }),
    diagnostic: {
      phase: "cancelled",
      code: "cancelled",
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      retryable: false,
      ambiguous,
      recovery: recovery(false, "none", "The request was cancelled; no automatic retry was scheduled."),
      usage: context.usage,
    },
  };
}

export function describeGatewayUnexpectedFailure(
  context: GatewayFailureContext,
  input: { requestSent: boolean; innerMessage?: string },
): GatewayFailureDescription {
  const inner = sanitizeGatewayText(input.innerMessage);
  const code = input.requestSent ? "internal_error" : "request_error";
  const phase = input.requestSent ? "stream" : "pre-stream";
  const raw = input.requestSent
    ? `Gateway inference failed unexpectedly after the request was sent${inner ? `: ${inner}` : ""} [${code}].${requestSuffix(context)}`
    : `Gateway inference failed unexpectedly before the request was sent${inner ? `: ${inner}` : ""} [${code}].${requestSuffix(context)}`;
  const decision: GatewayInferenceRecoveryDecision = input.requestSent ? "inspect-by-idempotency-key" : "no-retry";
  const reason = input.requestSent
    ? "An unexpected failure happened after the request may have reached the Gateway; automatic retry is disabled."
    : "An unexpected failure happened before the request reached the Gateway; automatic retry is disabled.";
  return {
    message: finalizeGatewayErrorMessage(raw, { ambiguous: input.requestSent }),
    diagnostic: {
      phase,
      code,
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      ...(inner ? { nativeMessage: inner } : {}),
      retryable: false,
      ambiguous: input.requestSent,
      recovery: recovery(false, decision, reason),
      usage: context.usage,
    },
  };
}

export interface GatewayRecoveryFailureInput {
  code: string;
  detail: string;
  phase?: "incomplete" | "stream" | "pre-stream";
  nativeMessage?: string;
  context: GatewayFailureContext;
}

export function describeGatewayRecoveryFailure(input: GatewayRecoveryFailureInput): GatewayFailureDescription {
  const { context } = input;
  const detail = sanitizeGatewayText(input.detail) ?? "safe replay is unavailable";
  const native = causeSuffix(input.nativeMessage);
  const raw = `Gateway recovery could not safely resume the interrupted request: ${detail} [${input.code}]. Known history was preserved; continue manually when ready.${native}${requestSuffix(context)}`;
  return {
    message: finalizeGatewayErrorMessage(raw, { ambiguous: true }),
    diagnostic: {
      phase: input.phase ?? "incomplete",
      code: input.code,
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      ...(sanitizeGatewayText(input.nativeMessage) ? { nativeMessage: sanitizeGatewayText(input.nativeMessage) } : {}),
      retryable: false,
      ambiguous: true,
      recovery: recovery(false, "inspect-by-idempotency-key", "Safe replay is unavailable; the response was not regenerated automatically and the request may have consumed quota. Continue manually after inspecting the request by Idempotency-Key."),
      usage: context.usage,
    },
  };
}
