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
}

export function createStreamTrace(): GatewayStreamTrace {
  return {
    eventCount: 0,
    usageReported: false,
    reportedUsage: GATEWAY_INFERENCE_UNREPORTED_USAGE,
    terminalEventSeen: false,
    bytes: 0,
    eof: false,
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
    if (type === "error") {
      trace.protocolError = {
        ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
        ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
      };
    } else if (type === "response.created") {
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
    } else if (type === "response.completed" || type === "response.incomplete") {
      trace.terminalEventSeen = true;
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
      if (response && isRecord(response.usage)) applyTraceUsage(trace, responsesUsageFrom(response.usage));
    } else if (type === "response.failed") {
      trace.terminalEventSeen = true;
      const response = isRecord(parsed.response) ? parsed.response : undefined;
      if (typeof response?.id === "string") trace.responseId = response.id;
      const error = isRecord(response?.error) ? response.error : undefined;
      const details = isRecord(response?.incomplete_details) ? response.incomplete_details : undefined;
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

export function monitorGatewayStream(upstream: ReadableStream<Uint8Array>, options: GatewayStreamMonitorOptions): ReadableStream<Uint8Array> {
  const { api, limits, signal, trace } = options;
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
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

  const flushFrame = () => {
    if (frameId !== undefined) {
      if (frameId !== "") trace.cursor = frameId;
      frameId = undefined;
    }
    const hasContent = frameEvent !== undefined || frameLines.length > 0;
    const data = frameLines.join("\n");
    const eventName = frameEvent;
    const raw = rawLines;
    frameEvent = undefined;
    frameLines = [];
    rawLines = [];
    frameBytes = 0;
    if (!hasContent) {
      if (raw.length === 0) outQueue.push(encoder.encode("\n"));
      return;
    }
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
          const { value, done } = await reader.read();
          if (closed) return;
          if (done) {
            finish(controller);
            return;
          }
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

const REJECTED_SUFFIX = " No automatic retry; billing and quota are unchanged by this rejected request.";
const AMBIGUOUS_SUFFIX = " Billing may already be recorded; no automatic retry (ambiguous outcome). Inspect the request by Idempotency-Key before any new generation.";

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
  const message = `Gateway inference denied locally: ${reason} [${code}]. No request was sent. No automatic retry.${requestSuffix(context)}`;
  return {
    message,
    diagnostic: {
      phase: "local",
      code,
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      recovery: recovery(false, decision, "The request was rejected before any network call."),
      usage: context.usage,
    },
  };
}

export function describeGatewayHttpError(error: GatewayError, context: GatewayFailureContext): GatewayFailureDescription {
  const statusSuffix = error.status !== undefined ? `, HTTP ${error.status}` : "";
  const cause = causeSuffix(error.nativeMessage);
  let message: string;
  let decision: GatewayInferenceRecoveryDecision;
  let reason: string;
  switch (error.code) {
    case "budget_exhausted":
      decision = "review-budget";
      reason = "The Gateway budget is exhausted; automatic retry is disabled and retrying cannot succeed until quota changes.";
      message = `Gateway budget exhausted: out of budget [budget_exhausted${statusSuffix}].`
        + (error.bindingRule ? ` Binding rule: ${error.bindingRule}.` : "")
        + `${cause}${requestSuffix(context)}${REJECTED_SUFFIX}`;
      break;
    case "unauthorized":
      decision = "reauthenticate";
      reason = "The device credential was rejected; reauthenticate before sending again.";
      message = `Gateway rejected the device credential; reauthenticate with /gateway login [unauthorized${statusSuffix}].${cause}${requestSuffix(context)}${REJECTED_SUFFIX}`;
      break;
    case "forbidden":
      decision = "review-access";
      reason = "The device is not authorized for this operation.";
      message = `Gateway authorization denied for this route; review Gateway access [forbidden${statusSuffix}].${cause}${requestSuffix(context)}${REJECTED_SUFFIX}`;
      break;
    case "rate_limited":
      decision = "manual-retry";
      reason = "The Gateway rejected the request before generation; automatic retry is disabled. A manual retry of the same step with the same Idempotency-Key is safe.";
      message = `Gateway rate limit reached [rate_limited${statusSuffix}].`
        + (error.retryAfter ? ` Retry after ${error.retryAfter}.` : "")
        + `${cause}${requestSuffix(context)}${REJECTED_SUFFIX}`;
      break;
    case "unavailable":
      decision = "manual-retry";
      reason = "The Gateway dependency reported itself unavailable before generation; automatic retry is disabled. A manual retry of the same step with the same Idempotency-Key is safe.";
      message = `Gateway reported an unavailable dependency [unavailable${statusSuffix}].${cause}${requestSuffix(context)}${REJECTED_SUFFIX}`;
      break;
    case "timeout":
      decision = "inspect-by-idempotency-key";
      reason = "The request timed out before headers arrived, so generation may already have occurred; automatic retry is disabled.";
      message = `Gateway request timed out before response headers [timeout].${cause}${requestSuffix(context)}${AMBIGUOUS_SUFFIX}`;
      break;
    case "network":
      decision = "inspect-by-idempotency-key";
      reason = "The request failed before headers arrived, so generation may already have occurred; automatic retry is disabled.";
      message = `Gateway request failed before the response started [network]: fetch failed.${cause}${requestSuffix(context)}${AMBIGUOUS_SUFFIX}`;
      break;
    case "cancelled":
      decision = "none";
      reason = "The request was cancelled before completion; automatic retry is disabled.";
      message = `Gateway request was cancelled [cancelled].${requestSuffix(context)}`;
      break;
    default: {
      const ambiguous = error.retryable === true || (error.status !== undefined && (error.status === 408 || error.status >= 500));
      decision = ambiguous ? "inspect-by-idempotency-key" : "no-retry";
      reason = ambiguous
        ? "The Gateway reported a failure that may have happened after generation started; automatic retry is disabled."
        : "The Gateway rejected the request; automatic retry is disabled, fix the cause before any manual retry.";
      message = `Gateway rejected the inference request: ${error.message} [${error.code}${statusSuffix}].${cause}${requestSuffix(context)}${ambiguous ? AMBIGUOUS_SUFFIX : REJECTED_SUFFIX}`;
      break;
    }
  }
  return {
    message,
    diagnostic: {
      phase: "pre-stream",
      code: error.code,
      ...(error.status !== undefined ? { status: error.status } : {}),
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      ...(error.nativeCode ? { nativeCode: error.nativeCode } : {}),
      ...(sanitizeGatewayText(error.nativeMessage) ? { nativeMessage: sanitizeGatewayText(error.nativeMessage) } : {}),
      ...(error.bindingRule ? { bindingRule: error.bindingRule } : {}),
      ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
      retryable: false,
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
  const message = `${label}: ${input.detail} [${input.code}${statusSuffix}].${native}`
    + " Billing may already be recorded; no automatic retry (ambiguous generation)."
    + `${requestSuffix(context)} Recovery: inspect the request metadata by Idempotency-Key; do not repeat the POST.`;
  const reason = input.phase === "incomplete"
    ? "The response stream ended before its terminal event; generation may already have occurred."
    : "The response started after HTTP 200 and then failed; generation may already have occurred.";
  return {
    message,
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
  const message = `Gateway inference cancelled before completion: ${detail} [cancelled].${requestSuffix(context)}`;
  return {
    message,
    diagnostic: {
      phase: "cancelled",
      code: "cancelled",
      requestId: context.requestId,
      ...(context.logicalId ? { logicalId: context.logicalId } : {}),
      ...(context.cursor ? { cursor: context.cursor } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
      retryable: false,
      recovery: recovery(false, "none", "The request was cancelled; no automatic retry was scheduled."),
      usage: context.usage,
    },
  };
}
