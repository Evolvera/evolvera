import { createHash, randomUUID } from "node:crypto";
import { AssistantMessageEventStream, stream as piAiStream, streamSimple as piAiStreamSimple } from "@earendil-works/pi-ai";
import { GATEWAY_API_PREFIX, GATEWAY_PROVIDER_ID, GATEWAY_TIMEOUT_MS, type GatewayRoute } from "./contract.js";
import { GatewayError, gatewayErrorFromHttp } from "./client.js";
import type { GatewayCatalogModel, GatewayCatalogProfile, GatewayCatalogStore } from "./catalog.js";
import {
  GATEWAY_INFERENCE_API_BY_OPERATION,
  GATEWAY_INFERENCE_LIMITS,
  GATEWAY_INFERENCE_UNREPORTED_USAGE,
  GATEWAY_INTERNAL_API_KEY,
  type GatewayInferenceDiagnostic,
  type GatewayInferenceLedger,
  type GatewayInferenceLimits,
  type GatewayInferenceRouteRef,
  type GatewayInferenceUsageInfo,
} from "./inference-state.js";
import {
  createStreamTrace,
  describeGatewayCancellation,
  describeGatewayHttpError,
  describeGatewayLocalDenial,
  describeGatewayRecoveryFailure,
  describeGatewayStreamFailure,
  describeGatewayUnexpectedFailure,
  finalizeGatewayErrorMessage,
  monitorGatewayStream,
  readBoundedText,
  sanitizeGatewayText,
  type GatewayFailureContext,
  type GatewayFailureDescription,
  type GatewayStreamTrace,
} from "./inference-transport.js";
import { isValidGatewaySessionId } from "./delegation.js";
import type {
  GatewayRecoveryInferenceHooks,
  GatewayRecoveryReplayPlan,
  GatewayRecoveryUnavailable,
} from "./recovery.js";
import {
  createJsonScanState,
  extractGatewayJsonError,
  synthesizeGatewayJsonErrorEvent,
  synthesizeGatewayJsonResponse,
} from "./inference-json.js";
import {
  GATEWAY_CONTROLS_OFF,
  GATEWAY_REPLAY_FIELD,
  GATEWAY_REPLAY_ROUTE_FIELD,
  applyGatewayRouteControls,
  deriveGatewayReplayRecords,
  evaluateGatewayRouteControls,
  gatewayRouteIdentity,
  selectGatewayResponseOutput,
  type GatewayRouteControls,
  type GatewayRouteIdentity,
} from "./controls.js";

export {
  GATEWAY_INFERENCE_API_BY_OPERATION,
  GATEWAY_INFERENCE_LIMITS,
  GATEWAY_INTERNAL_API_KEY,
  GatewayInferenceLedger,
  createGatewayInferenceLedger,
  mergeReportedUsage,
} from "./inference-state.js";
export type {
  GatewayInferenceDiagnostic,
  GatewayInferenceLimits,
  GatewayInferenceRecord,
  GatewayInferenceRecoveryDecision,
  GatewayInferenceRecoveryInfo,
  GatewayInferenceRouteRef,
  GatewayInferenceUsageInfo,
} from "./inference-state.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => !!signal);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

export interface GatewayInferenceControlsHost {
  resolve(identity: GatewayRouteIdentity): GatewayRouteControls;
}

export interface GatewayInferenceSessionInfo {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly delegated?: boolean;
}

export interface GatewayInferenceHost {
  readonly ledger: GatewayInferenceLedger;
  signal?(): AbortSignal | undefined;
  session?(): GatewayInferenceSessionInfo | undefined;
  fetchImpl?: typeof fetch;
  limits?: Partial<GatewayInferenceLimits>;
  timeoutMs?: number;
  readonly recovery?: GatewayRecoveryInferenceHooks;
  readonly controls?: GatewayInferenceControlsHost;
}

export interface GatewayInferenceHosts {
  readonly catalog: GatewayCatalogStore;
  activeProfile(): Promise<GatewayCatalogProfile | undefined>;
  isProfileActive(profile: GatewayCatalogProfile): boolean;
  onUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  onForbidden(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  authenticationError?(): string | undefined;
  revalidateProfile?(profile: GatewayCatalogProfile): Promise<boolean>;
  readonly inference: GatewayInferenceHost;
}

interface InferenceAttempt {
  id: string;
  requestId: string;
  logicalId?: string;
  idempotencyKey: string;
  profile: GatewayCatalogProfile;
  route: GatewayInferenceRouteRef;
  api: string;
  limits: GatewayInferenceLimits;
  mode: "stream" | "json";
  trace: GatewayStreamTrace;
  httpStatus?: number;
  retryAfter?: string;
  failure?: GatewayError;
  recoveryFailure?: GatewayRecoveryUnavailable;
  replay?: GatewayRecoveryReplayPlan;
  logicalNotified?: boolean;
  abortedCause?: "profile" | "user" | "other";
  started: boolean;
  finished: boolean;
  userSignal?: AbortSignal;
  hostSignal?: AbortSignal;
  effectiveSignal?: AbortSignal;
  timedOut: boolean;
  requestSent: boolean;
  sdkSignal?: AbortSignal;
}

class GatewayFetchSignal extends Error {
  constructor(readonly gatewayError: GatewayError) {
    super(gatewayError.message);
    this.name = "GatewayFetchSignal";
  }
}

function zeroUsage(): Record<string, unknown> {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function baseAssistantMessage(model: any, stopReason: "error" | "aborted"): Record<string, unknown> {
  return {
    role: "assistant",
    content: [],
    api: model?.api,
    provider: model?.provider,
    model: model?.id,
    usage: zeroUsage(),
    stopReason,
    timestamp: Date.now(),
  };
}

function buildTerminalError(
  model: any,
  base: unknown,
  stopReason: "error" | "aborted",
  errorMessage: string,
  diagnostic: GatewayInferenceDiagnostic,
): Record<string, unknown> {
  const source = isRecord(base) ? base : baseAssistantMessage(model, stopReason);
  const ambiguous = diagnostic.ambiguous === true || diagnostic.recovery.decision === "inspect-by-idempotency-key";
  const finalErrorMessage = finalizeGatewayErrorMessage(errorMessage, { ambiguous });
  const message: Record<string, unknown> = {
    role: "assistant",
    content: [],
    api: typeof source.api === "string" ? source.api : model?.api,
    provider: typeof source.provider === "string" ? source.provider : model?.provider,
    model: typeof source.model === "string" ? source.model : model?.id,
    usage: isRecord(source.usage) ? source.usage : zeroUsage(),
    stopReason,
    errorMessage: finalErrorMessage,
    timestamp: typeof source.timestamp === "number" ? source.timestamp : Date.now(),
  };
  if (typeof source.responseId === "string") message.responseId = source.responseId;
  if (typeof source.rawStopReason === "string") message.rawStopReason = source.rawStopReason;
  const existing = Array.isArray(source.diagnostics) ? source.diagnostics : [];
  message.diagnostics = [...existing, { type: "gateway_inference_error", timestamp: Date.now(), details: { ...diagnostic } }];
  return message;
}

function addUsageAbsentDiagnostic(message: Record<string, unknown>, attempt: InferenceAttempt): void {
  const existing = Array.isArray(message.diagnostics) ? message.diagnostics : [];
  message.diagnostics = [
    ...existing,
    {
      type: "gateway_usage_absent",
      timestamp: Date.now(),
      details: {
        route: { ...attempt.route },
        api: attempt.api,
        reason: "The origin response did not report usage; token and cost counters are placeholders, not measured values.",
      },
    },
  ];
}

function resolveRoute(model: any, catalog: GatewayCatalogStore): GatewayRoute | undefined {
  if (isRecord(model?.route) && typeof model.route.route_id === "string" && typeof model.route.provider === "string"
    && typeof model.route.operation === "string" && typeof model.route.model === "string") {
    return model.route as unknown as GatewayRoute;
  }
  const fromCatalog = catalog.models().find((entry) => entry.id === model?.id);
  return fromCatalog?.route;
}

function failureConfirmsTerminal(attempt: InferenceAttempt): boolean {
  if (attempt.recoveryFailure) return attempt.recoveryFailure.terminal === true;
  const failure = attempt.failure;
  if (!failure) return false;
  switch (failure.code) {
    case "budget_exhausted":
    case "unauthorized":
    case "forbidden":
    case "not_found":
    case "idempotency_conflict":
    case "stale_revision":
    case "invalid_request":
    case "rate_limited":
    case "unavailable":
      return true;
    case "http_error":
      return failure.status !== undefined && failure.status >= 400 && failure.status < 500 && failure.status !== 408;
    default:
      return false;
  }
}

function failureContext(attempt: InferenceAttempt): GatewayFailureContext {
  const usage = attempt.trace.usageReported ? attempt.trace.reportedUsage : GATEWAY_INFERENCE_UNREPORTED_USAGE;
  return {
    requestId: attempt.requestId,
    ...(attempt.logicalId ? { logicalId: attempt.logicalId } : {}),
    ...(attempt.trace.cursor ? { cursor: attempt.trace.cursor } : {}),
    ...(attempt.idempotencyKey ? { idempotencyKey: attempt.idempotencyKey } : {}),
    route: { ...attempt.route },
    usage,
  };
}

export function computeGatewayIdempotencyKey(account: string, route: GatewayInferenceRouteRef, stepId: string, body: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["pi.gateway.inference.v2", account, route.provider, route.operation, route.routeId, stepId, body]))
    .digest("hex");
  return `pi-${digest.slice(0, 40)}`;
}

function serializeRequestBody(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return "";
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return JSON.stringify(body);
}

function sseStringResponse(sse: string, headers: Headers, status: number): Response {
  const outHeaders = new Headers(headers);
  outHeaders.set("content-type", "text/event-stream");
  outHeaders.delete("content-length");
  const bytes = new TextEncoder().encode(sse);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(body, { status, headers: outHeaders });
}

function createGatewayFetch(
  hosts: GatewayInferenceHosts,
  attempt: InferenceAttempt,
  model: any,
  originalOnPayload: ((payload: unknown, model: unknown) => unknown | undefined | Promise<unknown | undefined>) | undefined,
  originalOnResponse: ((response: unknown, model: unknown) => void | Promise<void>) | undefined,
): typeof fetch {
  const ledger = hosts.inference.ledger;
  const fetchImpl = hosts.inference.fetchImpl ?? globalThis.fetch;
  const recovery = hosts.inference.recovery;
  let lastCursor: string | undefined;
  let lastReportedCount = 0;

  const progress = () => {
    const trace = attempt.trace;
    if (trace.cursor === lastCursor && trace.eventCount - lastReportedCount < 16) return;
    lastCursor = trace.cursor;
    lastReportedCount = trace.eventCount;
    ledger.update(attempt.id, {
      ...(trace.cursor !== undefined ? { cursor: trace.cursor } : {}),
      eventCount: trace.eventCount,
    });
  };

  const failReplayUnavailable = (detail: string): never => {
    attempt.recoveryFailure = { code: "recovery_unavailable", detail };
    const error = new GatewayError("Gateway recovery replay is unavailable.", { code: "unavailable" });
    attempt.failure = error;
    throw new GatewayFetchSignal(error);
  };

  async function runReplayFetch(plan: GatewayRecoveryReplayPlan): Promise<Response> {
    attempt.idempotencyKey = plan.idempotencyKey;
    if (plan.logicalId) attempt.logicalId = plan.logicalId;
    ledger.update(attempt.id, {
      requestId: attempt.requestId,
      idempotencyKey: plan.idempotencyKey,
      ...(attempt.logicalId ? { logicalId: attempt.logicalId } : {}),
    });
    if (attempt.effectiveSignal?.aborted) {
      attempt.abortedCause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : "other";
      const error = new GatewayError("Gateway request was cancelled.", { code: "cancelled" });
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    }
    attempt.requestSent = true;
    const opened = recovery ? await recovery.openReplay({
      plan,
      profile: attempt.profile,
      ...(attempt.effectiveSignal ? { signal: attempt.effectiveSignal } : {}),
    }) : undefined;
    if (attempt.effectiveSignal?.aborted) {
      attempt.abortedCause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : "other";
      const error = new GatewayError("Gateway request was cancelled.", { code: "cancelled" });
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    }
    if (!opened) failReplayUnavailable("safe replay is unavailable for the interrupted request");
    if (opened!.logicalId) attempt.logicalId = opened!.logicalId;
    attempt.httpStatus = 200;
    ledger.update(attempt.id, {
      logicalId: attempt.logicalId ?? attempt.requestId,
      idempotencyKey: plan.idempotencyKey,
      status: "streaming",
      mode: "stream",
    });
    const replayHeaders = new Headers({ "content-type": "text/event-stream" });
    if (attempt.logicalId) replayHeaders.set("x-request-id", attempt.logicalId);
    return handleSuccessResponse(new Response(opened!.stream, { status: 200, headers: replayHeaders }));
  }

  const reconnectStream = recovery
    ? async (trace: GatewayStreamTrace): Promise<ReadableStream<Uint8Array> | undefined> => {
        if (!hosts.isProfileActive(attempt.profile)) return undefined;
        if (!attempt.idempotencyKey) return undefined;
        const outcome = await recovery.recoverStream({
          stepId: attempt.id,
          idempotencyKey: attempt.idempotencyKey,
          ...(attempt.logicalId ? { logicalId: attempt.logicalId } : {}),
          ...(trace.cursor ? { cursor: trace.cursor } : {}),
          deliveredEvents: trace.eventCount,
          profile: attempt.profile,
          route: attempt.route,
          ...(attempt.effectiveSignal ? { signal: attempt.effectiveSignal } : {}),
          phase: "stream",
        });
        if (!outcome) return undefined;
        if (outcome.unavailable) {
          attempt.recoveryFailure = outcome.unavailable;
          return undefined;
        }
        if (!outcome.reconnect) return undefined;
        if (outcome.reconnect.logicalId && !attempt.logicalId) {
          attempt.logicalId = outcome.reconnect.logicalId;
          ledger.update(attempt.id, { logicalId: attempt.logicalId });
        }
        ledger.update(attempt.id, { status: "streaming" });
        return outcome.reconnect.stream;
      }
    : undefined;

  return (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
    const route = attempt.route;
    const profile = attempt.profile;
    attempt.sdkSignal = init.signal ?? undefined;
    if (attempt.replay) return runReplayFetch(attempt.replay);
    const target = new URL(`${GATEWAY_API_PREFIX}/inference/${encodeURIComponent(route.provider)}/${encodeURIComponent(route.operation)}`, profile.origin);
    if (target.origin !== profile.origin || !target.pathname.startsWith(`${GATEWAY_API_PREFIX}/inference/`)) {
      throw new GatewayError("Gateway inference path is not allowed.", { code: "configuration" });
    }
    const bodyText = serializeRequestBody(init.body);
    const idempotencyKey = computeGatewayIdempotencyKey(profile.account, route, attempt.id, bodyText);
    attempt.idempotencyKey = idempotencyKey;
    const headers = new Headers(init.headers as HeadersInit | undefined);
    const incomingRequestId = headers.get("x-request-id");
    if (incomingRequestId && incomingRequestId.trim()) attempt.requestId = incomingRequestId.trim();
    headers.delete("authorization");
    headers.delete("x-api-key");
    headers.delete("api-key");
    headers.delete("proxy-authorization");
    headers.delete("content-length");
    headers.delete("x-gateway-route");
    headers.delete("idempotency-key");
    headers.set("x-gateway-route", route.routeId);
    headers.set("idempotency-key", idempotencyKey);
    headers.set("x-request-id", attempt.requestId);
    headers.set("authorization", `Bearer ${profile.credential}`);
    headers.set("accept", "text/event-stream");
    headers.set("content-type", "application/json");
    ledger.update(attempt.id, { requestId: attempt.requestId, idempotencyKey });

    if (attempt.effectiveSignal?.aborted) {
      attempt.abortedCause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : "other";
      const error = new GatewayError("Gateway request was cancelled.", { code: "cancelled" });
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    }

    if (hosts.revalidateProfile) {
      let allowed = false;
      try {
        allowed = await hosts.revalidateProfile(profile);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        let message = "Gateway delegation for this session is no longer valid; run /gateway login.";
        try {
          message = hosts.authenticationError?.() ?? message;
        } catch {
          // The default message stays when the host cannot describe the denial.
        }
        const error = new GatewayError(message, { code: "authentication" });
        attempt.failure = error;
        throw new GatewayFetchSignal(error);
      }
      if (attempt.effectiveSignal?.aborted) {
        attempt.abortedCause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : "other";
        const cancelled = new GatewayError("Gateway request was cancelled.", { code: "cancelled" });
        attempt.failure = cancelled;
        throw new GatewayFetchSignal(cancelled);
      }
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      attempt.timedOut = true;
      timeoutController.abort();
    }, Number.isSafeInteger(hosts.inference.timeoutMs) && hosts.inference.timeoutMs! > 0 ? hosts.inference.timeoutMs! : GATEWAY_TIMEOUT_MS);
    const fetchSignal = combineSignals([init.signal ?? undefined, attempt.effectiveSignal, timeoutController.signal]);
    recovery?.onBeforeSend({ stepId: attempt.id, idempotencyKey, route, profile });
    attempt.requestSent = true;
    let response: Response;
    try {
      response = await fetchImpl(target, {
        method: "POST",
        headers,
        body: bodyText,
        signal: fetchSignal,
        redirect: "manual",
      });
    } catch (cause) {
      const hostAborted = !!attempt.hostSignal?.aborted;
      const userAborted = !!attempt.userSignal?.aborted;
      let error: GatewayError;
      if (hostAborted || userAborted) {
        attempt.abortedCause = hostAborted ? "profile" : "user";
        error = new GatewayError("Gateway request was cancelled.", { code: "cancelled", cause });
      } else if (attempt.timedOut || init.signal?.aborted) {
        error = new GatewayError("Gateway request timed out before the response started.", {
          code: "timeout", cause, nativeMessage: cause instanceof Error ? cause.message : undefined,
        });
      } else {
        error = new GatewayError("Gateway request failed before the response started.", {
          code: "network", cause, nativeMessage: cause instanceof Error ? cause.message : undefined,
        });
      }
      if (recovery && !hostAborted && !userAborted) {
        const outcome = await recovery.recoverStream({
          stepId: attempt.id,
          idempotencyKey,
          ...(attempt.logicalId ? { logicalId: attempt.logicalId } : {}),
          deliveredEvents: 0,
          profile,
          route,
          ...(attempt.effectiveSignal ? { signal: attempt.effectiveSignal } : {}),
          phase: "pre-headers",
        });
        if (attempt.effectiveSignal?.aborted) {
          attempt.abortedCause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : "other";
          const cancelled = new GatewayError("Gateway request was cancelled.", { code: "cancelled", cause });
          attempt.failure = cancelled;
          throw new GatewayFetchSignal(cancelled);
        }
        if (outcome?.reconnect) {
          if (outcome.reconnect.logicalId && !attempt.logicalId) {
            attempt.logicalId = outcome.reconnect.logicalId;
            ledger.update(attempt.id, { logicalId: attempt.logicalId });
          }
          attempt.httpStatus = 200;
          const headers = new Headers({ "content-type": "text/event-stream" });
          if (attempt.logicalId) headers.set("x-request-id", attempt.logicalId);
          return await handleSuccessResponse(new Response(outcome.reconnect.stream, { status: 200, headers }));
        }
        if (outcome?.unavailable) attempt.recoveryFailure = outcome.unavailable;
      }
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    } finally {
      clearTimeout(timer);
    }

    attempt.httpStatus = response.status;
    const responseHeaders = response.headers;
    const logical = responseHeaders.get("x-request-id");
    if (logical) attempt.logicalId = logical;
    else if (!attempt.logicalId) attempt.logicalId = attempt.requestId;
    if (attempt.logicalId && recovery && !attempt.logicalNotified) {
      attempt.logicalNotified = true;
      recovery.onLogicalId({ stepId: attempt.id, logicalId: attempt.logicalId });
    }
    attempt.retryAfter = responseHeaders.get("retry-after") ?? undefined;
    const gatewayCursor = responseHeaders.get("x-gateway-cursor");
    if (gatewayCursor) attempt.trace.cursor = gatewayCursor;
    ledger.update(attempt.id, {
      logicalId: attempt.logicalId,
      ...(gatewayCursor ? { cursor: gatewayCursor } : {}),
      ...(attempt.idempotencyKey ? { idempotencyKey: attempt.idempotencyKey } : {}),
    });

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      void response.body?.cancel().catch(() => undefined);
      const error = new GatewayError("Gateway redirects are not followed; verify the configured origin.", { code: "redirect", status: response.status, requestId: attempt.logicalId });
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    }
    if (response.status < 200 || response.status >= 300) {
      const readSignal = init.signal ?? attempt.effectiveSignal;
      let parsed: unknown;
      try {
        const text = await readBoundedText(response, attempt.limits.maxErrorBodyBytes, readSignal);
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      const error = gatewayErrorFromHttp(response.status, parsed, responseHeaders, attempt.requestId);
      attempt.failure = error;
      throw new GatewayFetchSignal(error);
    }
    return handleSuccessResponse(response);
  }) as typeof fetch;

  async function handleSuccessResponse(response: Response): Promise<Response> {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const readSignal = attempt.effectiveSignal;
    if (contentType.includes("text/event-stream")) {
      if (!response.body) {
        attempt.trace.limitFailure = { code: "invalid_response", message: "Gateway stream response had no body." };
        throw new GatewayFetchSignal(new GatewayError("Gateway stream response had no body.", { code: "invalid_contract" }));
      }
      attempt.mode = "stream";
      ledger.update(attempt.id, { mode: "stream", status: "streaming" });
      const signal = combineSignals([readSignal, attempt.sdkSignal]);
      const monitored = monitorGatewayStream(response.body, {
        api: attempt.api,
        limits: attempt.limits,
        ...(signal ? { signal } : {}),
        trace: attempt.trace,
        onUpdate: progress,
        ...(reconnectStream ? { reconnect: reconnectStream } : {}),
      });
      return new Response(monitored, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
    }
    if (contentType.includes("application/json")) {
      attempt.mode = "json";
      ledger.update(attempt.id, { mode: "json", status: "streaming" });
      let text: string;
      try {
        text = await readBoundedText(response, attempt.limits.maxResponseBytes, readSignal ?? attempt.sdkSignal);
      } catch (cause) {
        attempt.trace.limitFailure = {
          code: "invalid_response",
          message: cause instanceof Error && /exceeded the maximum/.test(cause.message)
            ? `Gateway response exceeded the maximum of ${attempt.limits.maxResponseBytes} bytes.`
            : "Gateway JSON response could not be read.",
        };
        throw new GatewayFetchSignal(new GatewayError("Gateway JSON response could not be read.", { code: "invalid_contract", cause }));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        attempt.trace.limitFailure = { code: "invalid_json", message: "Gateway returned invalid JSON after HTTP 200." };
        throw new GatewayFetchSignal(new GatewayError("Gateway returned invalid JSON after HTTP 200.", { code: "invalid_contract", cause }));
      }
      const jsonError = extractGatewayJsonError(parsed);
      if (jsonError) {
        attempt.trace.protocolError = { ...jsonError };
        attempt.trace.terminalEventSeen = true;
        return sseStringResponse(synthesizeGatewayJsonErrorEvent(attempt.api, jsonError), response.headers, response.status);
      }
      let synthesized: ReturnType<typeof synthesizeGatewayJsonResponse>;
      try {
        synthesized = synthesizeGatewayJsonResponse(attempt.api, parsed, attempt.route.model);
      } catch (cause) {
        attempt.trace.limitFailure = {
          code: "invalid_response",
          message: cause instanceof Error ? cause.message : "Gateway returned an incompatible JSON response.",
        };
        throw new GatewayFetchSignal(new GatewayError("Gateway returned an incompatible JSON response.", { code: "invalid_contract", cause }));
      }
      attempt.trace.usageReported = synthesized.state.usageReported;
      attempt.trace.reportedUsage = synthesized.state.reportedUsage;
      attempt.trace.terminalEventSeen = synthesized.state.terminalEventSeen;
      if (synthesized.state.protocolError) attempt.trace.protocolError = synthesized.state.protocolError;
      if (synthesized.state.responseId) attempt.trace.responseId = synthesized.state.responseId;
      attempt.trace.eventCount += synthesized.state.eventCount;
      ledger.update(attempt.id, { eventCount: attempt.trace.eventCount });
      return sseStringResponse(synthesized.sse, response.headers, response.status);
    }
    void response.body?.cancel().catch(() => undefined);
    attempt.trace.limitFailure = { code: "invalid_response", message: "Gateway inference response used an unsupported content type." };
    throw new GatewayFetchSignal(new GatewayError("Gateway inference response used an unsupported content type.", { code: "invalid_contract" }));
  }
}

export function createGatewayInferenceStream(
  hosts: GatewayInferenceHosts,
  model: any,
  context: unknown,
  options: any,
  simple: boolean,
): any {
  const stream = new AssistantMessageEventStream();
  const ledger = hosts.inference.ledger;
  let sessionInfo: GatewayInferenceSessionInfo | undefined;
  try {
    sessionInfo = hosts.inference.session?.();
  } catch {
    sessionInfo = undefined;
  }
  const requestedSessionId = isRecord(options) && typeof options.sessionId === "string" && isValidGatewaySessionId(options.sessionId)
    ? options.sessionId
    : undefined;
  const sessionId = requestedSessionId ?? sessionInfo?.sessionId;
  const ownerSessionId = sessionInfo
    ? (sessionInfo.delegated ? sessionInfo.parentSessionId ?? sessionInfo.sessionId : sessionInfo.sessionId)
    : undefined;
  const delegated = !!ownerSessionId && !!sessionId && sessionId !== ownerSessionId;
  const parentSessionId = delegated ? ownerSessionId : undefined;
  const sessionPatch = sessionId
    ? {
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(delegated ? { delegated: true } : {}),
    }
    : {};
  const limits: GatewayInferenceLimits = { ...GATEWAY_INFERENCE_LIMITS, ...(hosts.inference.limits ?? {}) };
  let id = randomUUID();
  const requestId = randomUUID();
  const route = resolveRoute(model, hosts.catalog);
  const routeRef: GatewayInferenceRouteRef = {
    provider: typeof route?.provider === "string" ? route.provider : "",
    operation: typeof route?.operation === "string" ? route.operation : "",
    routeId: typeof route?.route_id === "string" ? route.route_id : "",
    model: typeof route?.model === "string" ? route.model : "",
  };
  let ended = false;
  let attemptRef: InferenceAttempt | undefined;
  const push = (event: unknown) => {
    if (ended) return;
    stream.push(event);
  };
  const end = () => {
    if (ended) return;
    ended = true;
    stream.end();
  };

  const failLocal = (code: string, reason: string, decision?: "none" | "reauthenticate" | "review-access" | "review-budget"): void => {
    const ctx: GatewayFailureContext = { requestId, route: routeRef, usage: GATEWAY_INFERENCE_UNREPORTED_USAGE };
    const description = describeGatewayLocalDenial(code, reason, ctx, decision ?? "none");
    ledger.register({ id, requestId, route: routeRef, mode: "local", ...sessionPatch });
    ledger.update(id, { status: "error", logicalId: requestId, diagnostic: description.diagnostic });
    push({ type: "error", reason: "error", error: buildTerminalError(model, baseAssistantMessage(model, "error"), "error", description.message, description.diagnostic) });
    end();
  };

  void (async () => {
    if (!isRecord(model) || model.provider !== GATEWAY_PROVIDER_ID) {
      failLocal("invalid_request", "The selected model is not a Gateway chat model.");
      return;
    }
    if (!route) {
      failLocal("stale_route", "The Gateway model has no route metadata; refresh the catalog with /gateway refresh.");
      return;
    }
    const certifiedApi = GATEWAY_INFERENCE_API_BY_OPERATION[route.operation];
    if (!certifiedApi) {
      failLocal("unsupported_operation", `Gateway operation "${route.operation}" is not certified for PI transport.`);
      return;
    }
    if (certifiedApi !== model.api) {
      failLocal("unsupported_operation", `Gateway operation "${route.operation}" is not certified for PI API "${String(model.api)}".`);
      return;
    }
    if (!isRecord(context) || !Array.isArray(context.messages)) {
      failLocal("invalid_request", "Gateway inference requires a request transcript.");
      return;
    }

    let profile: GatewayCatalogProfile | undefined;
    try {
      profile = await hosts.activeProfile();
    } catch {
      profile = undefined;
    }
    if (!profile) {
      let reason = "Gateway has no active profile; run /gateway login.";
      try {
        reason = hosts.authenticationError?.() ?? reason;
      } catch {
        // The default message stays when the host cannot describe the denial.
      }
      failLocal("authentication", reason, "reauthenticate");
      return;
    }
    if (typeof model.baseUrl === "string" && model.baseUrl !== profile.origin) {
      failLocal("configuration", "The Gateway model origin does not match the active profile.");
      return;
    }
    if (typeof options?.apiKey === "string" && options.apiKey && options.apiKey !== profile.credential) {
      failLocal("configuration", "The Gateway request credential does not match the active profile.", "reauthenticate");
      return;
    }
    const snapshot = hosts.catalog.current;
    const snapshotMatches = !!snapshot && snapshot.profile.origin === profile.origin && snapshot.profile.account === profile.account;
    const routeInSnapshot = snapshotMatches && snapshot.routes.some((entry) => entry.route_id === route.route_id && entry.provider === route.provider && entry.operation === route.operation && entry.model === route.model);
    const scopeAllows = snapshotMatches && snapshot.providers.some((entry) => entry.id === route.provider && entry.operations.includes(route.operation));
    if (!routeInSnapshot || !scopeAllows) {
      failLocal("stale_route", "Gateway route is not present in the authorized catalog snapshot; refresh the catalog with /gateway refresh.");
      return;
    }
    if (!hosts.isProfileActive(profile)) {
      failLocal("profile_inactive", "The Gateway profile is no longer active; run /gateway refresh or /gateway login.", "reauthenticate");
      return;
    }
    const authorizedRoute = snapshot!.routes.find((entry) => entry.route_id === route.route_id
      && entry.provider === route.provider && entry.operation === route.operation && entry.model === route.model);
    if (!authorizedRoute) {
      failLocal("stale_route", "Gateway route is not present in the authorized catalog snapshot; refresh the catalog with /gateway refresh.");
      return;
    }
    const routeIdentity = gatewayRouteIdentity(profile.origin, authorizedRoute);
    const controlsState = hosts.inference.controls?.resolve(routeIdentity) ?? GATEWAY_CONTROLS_OFF;
    const thinkingInput = {
      ...(typeof options?.reasoning === "string" ? { thinkingLevel: options.reasoning } : {}),
      ...(typeof options?.reasoningEffort === "string" ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(isRecord(model.thinkingLevelMap) ? { thinkingLevelMap: model.thinkingLevelMap as Readonly<Record<string, string | null>> } : {}),
    };
    const controlDenial = evaluateGatewayRouteControls({ route: authorizedRoute, api: certifiedApi, controls: controlsState, thinking: thinkingInput });
    if (controlDenial) {
      failLocal(controlDenial.code, controlDenial.reason);
      return;
    }
    const controlInput = {
      route: authorizedRoute,
      identity: routeIdentity,
      api: certifiedApi,
      controls: controlsState,
      ...(isRecord(context) && Array.isArray(context.messages) ? { messages: context.messages as readonly unknown[] } : {}),
    };

    const recovery = hosts.inference.recovery;
    const replayPlan = recovery?.takeReplay({ profile, route: routeRef });
    if (replayPlan) id = replayPlan.stepId;

    const userSignal = options?.signal instanceof AbortSignal ? options.signal : undefined;
    const hostSignal = hosts.inference.signal?.();
    const effectiveSignal = combineSignals([userSignal, hostSignal]);
    const attempt: InferenceAttempt = {
      id,
      requestId,
      idempotencyKey: "",
      profile,
      route: routeRef,
      api: certifiedApi,
      limits,
      mode: "stream",
      trace: createStreamTrace(),
      started: false,
      finished: false,
      timedOut: false,
      requestSent: false,
      ...(replayPlan ? { replay: replayPlan } : {}),
      ...(userSignal ? { userSignal } : {}),
      ...(hostSignal ? { hostSignal } : {}),
      ...(effectiveSignal ? { effectiveSignal } : {}),
    };
    attemptRef = attempt;
    ledger.register({
      id, requestId, route: routeRef, account: profile.account, mode: "stream", ...sessionPatch,
      ...(replayPlan ? { idempotencyKey: replayPlan.idempotencyKey } : {}),
    });

    const usageForLedger = (): GatewayInferenceUsageInfo => attempt.trace.usageReported ? attempt.trace.reportedUsage : GATEWAY_INFERENCE_UNREPORTED_USAGE;
    const finishRecord = (patch: Record<string, unknown>): void => {
      ledger.update(attempt.id, {
        logicalId: attempt.logicalId ?? attempt.requestId,
        ...(attempt.trace.cursor !== undefined ? { cursor: attempt.trace.cursor } : {}),
        eventCount: attempt.trace.eventCount,
        usage: usageForLedger(),
        mode: attempt.mode,
        ...(attempt.trace.responseId ? { responseId: attempt.trace.responseId } : {}),
        ...patch,
      } as never);
    };

    if (effectiveSignal?.aborted) {
      const description = describeGatewayCancellation(hostSignal?.aborted ? "profile" : userSignal?.aborted ? "user" : "other", "pre-stream", failureContext(attempt));
      finishRecord({ status: "aborted", diagnostic: description.diagnostic });
      push({ type: "error", reason: "aborted", error: buildTerminalError(model, baseAssistantMessage(model, "aborted"), "aborted", description.message, description.diagnostic) });
      end();
      return;
    }

    const originalOnPayload = typeof options?.onPayload === "function" ? options.onPayload : undefined;
    const originalOnResponse = typeof options?.onResponse === "function" ? options.onResponse : undefined;
    const wrappedOnPayload = async (payload: unknown, modelArg: unknown): Promise<unknown> => {
      let next: unknown = isRecord(payload) ? { ...payload, model: routeRef.model } : payload;
      if (originalOnPayload) {
        const replaced = await originalOnPayload(next, modelArg);
        if (replaced !== undefined) next = replaced;
      }
      return isRecord(next) ? applyGatewayRouteControls(next, controlInput) : next;
    };
    const wrappedOnResponse = async (response: any, modelArg: unknown): Promise<void> => {
      if (isRecord(response)) {
        if (typeof response.status === "number" && attempt.httpStatus === undefined) attempt.httpStatus = response.status;
        const headers = isRecord(response.headers) ? response.headers : {};
        for (const [name, value] of Object.entries(headers)) {
          const lower = name.toLowerCase();
          if (lower === "x-request-id" && typeof value === "string" && value && !attempt.logicalId) {
            attempt.logicalId = value;
            ledger.update(attempt.id, { logicalId: value });
            if (recovery && !attempt.logicalNotified) {
              attempt.logicalNotified = true;
              recovery.onLogicalId({ stepId: attempt.id, logicalId: value });
            }
          }
          if (lower === "x-gateway-cursor" && typeof value === "string" && value) {
            attempt.trace.cursor = value;
            ledger.update(attempt.id, { cursor: value });
          }
        }
      }
      if (originalOnResponse) await originalOnResponse(response, modelArg);
    };
    const gatewayFetch = createGatewayFetch(hosts, attempt, model, wrappedOnPayload, wrappedOnResponse);
    const innerOptions: Record<string, unknown> = {
      ...(isRecord(options) ? options : {}),
      apiKey: GATEWAY_INTERNAL_API_KEY,
      fetch: gatewayFetch,
      maxRetries: 0,
      onPayload: wrappedOnPayload,
      onResponse: wrappedOnResponse,
    };
    if (innerOptions.reasoning === "off") delete innerOptions.reasoning;
    if (effectiveSignal) innerOptions.signal = effectiveSignal;
    else delete innerOptions.signal;

    const emitCancellation = (base: unknown, phase: "pre-stream" | "stream"): void => {
      const cause = attempt.hostSignal?.aborted ? "profile" : attempt.userSignal?.aborted ? "user" : attempt.abortedCause ?? "other";
      const description = describeGatewayCancellation(cause, phase, failureContext(attempt));
      if (cause === "user" && recovery && attempt.requestSent) {
        recovery.onExplicitAbort({
          stepId: attempt.id,
          idempotencyKey: attempt.idempotencyKey,
          ...(attempt.logicalId ? { logicalId: attempt.logicalId } : {}),
          profile: attempt.profile,
          route: attempt.route,
        });
      } else if (recovery && attempt.requestSent) {
        recovery.releaseClaim(attempt.id);
      }
      finishRecord({ status: "aborted", diagnostic: description.diagnostic });
      push({ type: "error", reason: "aborted", error: buildTerminalError(model, base, "aborted", description.message, description.diagnostic) });
      end();
    };

    const resolveErrorDescription = (innerMessage: string | undefined): GatewayFailureDescription => {
      const trace = attempt.trace;
      if (attempt.recoveryFailure && !trace.limitFailure) {
        return describeGatewayRecoveryFailure({
          code: attempt.recoveryFailure.code,
          detail: attempt.recoveryFailure.detail,
          phase: attempt.httpStatus !== undefined ? "incomplete" : "pre-stream",
          ...(innerMessage ? { nativeMessage: innerMessage } : {}),
          context: failureContext(attempt),
        });
      }
      if (attempt.failure) return describeGatewayHttpError(attempt.failure, failureContext(attempt));
      if (trace.limitFailure) {
        return describeGatewayStreamFailure({
          code: trace.limitFailure.code,
          detail: trace.limitFailure.message,
          phase: "stream",
          ...(attempt.httpStatus !== undefined ? { status: attempt.httpStatus } : {}),
          context: failureContext(attempt),
        });
      }
      if (trace.deadlineExceeded) {
        return describeGatewayStreamFailure({
          code: "reasoning_deadline_exceeded",
          detail: "the persistent reasoning deadline expired; the turn ended incomplete and no new window was opened",
          phase: "incomplete",
          ...(attempt.httpStatus !== undefined ? { status: attempt.httpStatus } : {}),
          ...(innerMessage ? { nativeMessage: innerMessage } : {}),
          context: failureContext(attempt),
        });
      }
      if (trace.protocolError) {
        return describeGatewayStreamFailure({
          code: "stream_error",
          detail: "the origin reported an error after the response started",
          phase: "stream",
          ...(attempt.httpStatus !== undefined ? { status: attempt.httpStatus } : {}),
          ...(trace.protocolError.code ? { nativeCode: trace.protocolError.code } : {}),
          ...(trace.protocolError.message ? { nativeMessage: trace.protocolError.message } : {}),
          context: failureContext(attempt),
        });
      }
      if (attempt.httpStatus !== undefined) {
        if (!trace.terminalEventSeen) {
          return describeGatewayStreamFailure({
            code: "incomplete_response",
            detail: `the ${attempt.route.operation} stream ended before its terminal event`,
            phase: "incomplete",
            status: attempt.httpStatus,
            ...(innerMessage ? { nativeMessage: innerMessage } : {}),
            context: failureContext(attempt),
          });
        }
        return describeGatewayStreamFailure({
          code: "stream_error",
          detail: "the stream terminated with an error after its terminal event",
          phase: "stream",
          status: attempt.httpStatus,
          ...(innerMessage ? { nativeMessage: innerMessage } : {}),
          context: failureContext(attempt),
        });
      }
      return describeGatewayUnexpectedFailure(failureContext(attempt), {
        requestSent: attempt.requestSent,
        ...(innerMessage ? { innerMessage } : {}),
      });
    };

    const handleErrorEvent = async (base: unknown, reasonHint: "error" | "aborted"): Promise<void> => {
      if (attempt.finished) return;
      attempt.finished = true;
      const trace = attempt.trace;
      const aborted = reasonHint === "aborted" || !!attempt.effectiveSignal?.aborted || !!attempt.hostSignal?.aborted
        || !!attempt.userSignal?.aborted || attempt.failure?.code === "cancelled";
      if (aborted) {
        emitCancellation(base, attempt.httpStatus !== undefined ? "stream" : "pre-stream");
        return;
      }
      const innerMessage = isRecord(base) && typeof base.errorMessage === "string" ? sanitizeGatewayText(base.errorMessage) : undefined;
      const description = resolveErrorDescription(innerMessage);
      const failure = attempt.failure;
      if (failure && (failure.code === "unauthorized" || failure.code === "forbidden") && hosts.isProfileActive(attempt.profile)) {
        try {
          if (failure.code === "unauthorized") await hosts.onUnauthorized(failure, attempt.profile);
          else await hosts.onForbidden(failure, attempt.profile);
        } catch {
          // The authorization side effect cannot hide the inference failure.
        }
      }
      finishRecord({ status: "error", diagnostic: description.diagnostic });
      if (recovery && attempt.requestSent) {
        if (failureConfirmsTerminal(attempt)) {
          recovery.onTerminal({ stepId: attempt.id, state: attempt.recoveryFailure?.terminalState ?? "failed" });
        } else {
          recovery.releaseClaim(attempt.id);
        }
      }
      push({ type: "error", reason: "error", error: buildTerminalError(model, base, "error", description.message, description.diagnostic) });
      end();
    };

    const handleDoneEvent = (event: any): void => {
      if (attempt.finished) return;
      attempt.finished = true;
      if (!hosts.isProfileActive(attempt.profile)) {
        emitCancellation(event?.message, "stream");
        return;
      }
      const message = isRecord(event?.message) ? event.message : baseAssistantMessage(model, "error");
      const trace = attempt.trace;
      if (!trace.usageReported) addUsageAbsentDiagnostic(message, attempt);
      if (typeof trace.responseId === "string") message.responseId ??= trace.responseId;
      if (attempt.api === "openai-responses") {
        const replay = deriveGatewayReplayRecords(selectGatewayResponseOutput(trace));
        if (replay.length > 0) {
          message[GATEWAY_REPLAY_FIELD] = replay;
          message[GATEWAY_REPLAY_ROUTE_FIELD] = controlInput.identity;
        }
      }
      finishRecord({ status: "completed", ...(typeof message.responseId === "string" ? { responseId: message.responseId } : {}) });
      push(event);
      end();
    };

    let inner: any;
    try {
      inner = simple
        ? piAiStreamSimple(model, context, innerOptions)
        : piAiStream(model, context, innerOptions);
    } catch {
      await handleErrorEvent(baseAssistantMessage(model, "error"), "error");
      return;
    }
    try {
      for await (const event of inner) {
        if (!isRecord(event)) continue;
        if (event.type === "start") {
          attempt.started = true;
          push(event);
          continue;
        }
        if (event.type === "done") {
          handleDoneEvent(event);
          return;
        }
        if (event.type === "error") {
          await handleErrorEvent(event.error, event.reason === "aborted" ? "aborted" : "error");
          return;
        }
        push(event);
      }
      if (!attempt.finished) await handleErrorEvent(baseAssistantMessage(model, "error"), "error");
    } catch {
      if (!attempt.finished) await handleErrorEvent(baseAssistantMessage(model, "error"), "error");
    }
  })().catch((error) => {
    if (!ended) {
      const innerMessage = error instanceof Error ? sanitizeGatewayText(error.message) : undefined;
      const usage = attemptRef?.trace.usageReported ? attemptRef.trace.reportedUsage : GATEWAY_INFERENCE_UNREPORTED_USAGE;
      const ctx: GatewayFailureContext = {
        requestId: attemptRef?.requestId ?? requestId,
        ...(attemptRef?.logicalId ? { logicalId: attemptRef.logicalId } : {}),
        ...(attemptRef?.trace.cursor ? { cursor: attemptRef.trace.cursor } : {}),
        ...(attemptRef?.idempotencyKey ? { idempotencyKey: attemptRef.idempotencyKey } : {}),
        route: routeRef,
        usage,
      };
      const description = attemptRef
        ? describeGatewayUnexpectedFailure(ctx, { requestSent: attemptRef.requestSent, ...(innerMessage ? { innerMessage } : {}) })
        : describeGatewayLocalDenial("internal_error", "The Gateway inference transport failed unexpectedly.", ctx, "no-retry");
      try {
        if (attemptRef && ledger.get(attemptRef.id)) {
          ledger.update(attemptRef.id, {
            status: "error",
            logicalId: attemptRef.logicalId ?? attemptRef.requestId,
            ...(attemptRef.trace.cursor !== undefined ? { cursor: attemptRef.trace.cursor } : {}),
            eventCount: attemptRef.trace.eventCount,
            usage,
            mode: attemptRef.mode,
            diagnostic: description.diagnostic,
          });
        } else {
          ledger.register({ id, requestId, route: routeRef, mode: "local", ...sessionPatch });
          ledger.update(id, { status: "error", logicalId: requestId, diagnostic: description.diagnostic });
        }
      } catch {
        // Ledger updates cannot mask the stream termination.
      }
      if (attemptRef?.requestSent && hosts.inference.recovery) {
        if (failureConfirmsTerminal(attemptRef)) {
          hosts.inference.recovery.onTerminal({ stepId: attemptRef.id, state: attemptRef.recoveryFailure?.terminalState ?? "failed" });
        } else {
          hosts.inference.recovery.releaseClaim(attemptRef.id);
        }
      }
      push({ type: "error", reason: "error", error: buildTerminalError(model, baseAssistantMessage(model, "error"), "error", description.message, description.diagnostic) });
      end();
    }
  });

  return stream;
}
