import { randomUUID } from "node:crypto";
import {
  GATEWAY_API_PREFIX,
  GATEWAY_TIMEOUT_MS,
  type GatewayClientOptions,
  type GatewayHttpResult,
  type GatewayModels,
  type GatewayOperation,
  type GatewayProfile,
  type GatewayProvider,
  type GatewayRequestOptions,
  type GatewayRoute,
  type GatewayUsage,
} from "./contract.js";

export type GatewayErrorCode =
  | "configuration"
  | "authentication"
  | "redirect"
  | "timeout"
  | "cancelled"
  | "network"
  | "invalid_contract"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "idempotency_conflict"
  | "stale_revision"
  | "invalid_request"
  | "rate_limited"
  | "budget_exhausted"
  | "unavailable"
  | "http_error";

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;
  readonly requestId?: string;
  readonly retryAfter?: string;
  readonly retryable?: boolean;
  readonly bindingRule?: string;
  readonly nativeCode?: string;
  readonly nativeMessage?: string;

  constructor(message: string, options: {
    code: GatewayErrorCode;
    status?: number;
    requestId?: string;
    retryAfter?: string;
    retryable?: boolean;
    bindingRule?: string;
    nativeCode?: string;
    nativeMessage?: string;
    cause?: unknown;
  }) {
    super(message, { cause: options.cause });
    this.name = "GatewayError";
    this.code = options.code;
    this.status = options.status;
    this.requestId = options.requestId;
    this.retryAfter = options.retryAfter;
    this.retryable = options.retryable;
    this.bindingRule = options.bindingRule;
    this.nativeCode = options.nativeCode;
    this.nativeMessage = options.nativeMessage;
  }
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new GatewayError("Gateway URL must be an absolute HTTPS origin.", { code: "configuration", cause });
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new GatewayError("Gateway URL must be an HTTPS origin without path, query, or credentials.", { code: "configuration" });
  }
  return url;
}

function validOperation(value: unknown): value is GatewayOperation {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

function validProviderId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

function asNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function contractError(message: string, cause?: unknown): GatewayError {
  return new GatewayError(message, { code: "invalid_contract", cause });
}

function parseProfile(value: unknown): GatewayProfile {
  if (!isRecord(value)) throw contractError("Gateway profile response is not a JSON object; check API /v1 compatibility.");
  return value;
}

function parseProviders(value: unknown): GatewayProvider[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) {
    throw contractError("Gateway provider response is incompatible with API /v1.");
  }
  return value.providers.map((item) => {
    if (!isRecord(item) || !validProviderId(item.id) || !asNonemptyString(item.health) || !Array.isArray(item.operations)
      || !item.operations.every(validOperation)) {
      throw contractError("Gateway provider response is incompatible with API /v1.");
    }
    return { id: item.id, health: item.health, operations: item.operations };
  });
}

function parseRoute(value: unknown): GatewayRoute {
  if (!isRecord(value)
    || !asNonemptyString(value.route_id)
    || !validProviderId(value.provider)
    || !asNonemptyString(value.model)
    || !validOperation(value.operation)
    || !Number.isSafeInteger(value.context) || Number(value.context) <= 0
    || !Number.isSafeInteger(value.max_output) || Number(value.max_output) <= 0
    || !Array.isArray(value.input) || !value.input.every(asNonemptyString)
    || !Array.isArray(value.efforts) || !value.efforts.every(asNonemptyString)
    || typeof value.fast !== "boolean" || typeof value.persistent !== "boolean") {
    throw contractError("Gateway model catalog is incompatible with API /v1.");
  }
  return {
    route_id: value.route_id,
    provider: value.provider,
    model: value.model,
    operation: value.operation,
    context: Number(value.context),
    max_output: Number(value.max_output),
    input: value.input,
    efforts: value.efforts,
    fast: value.fast,
    persistent: value.persistent,
  };
}

function parseModels(value: unknown): GatewayModels {
  if (!isRecord(value) || !asNonemptyString(value.revision) || !Array.isArray(value.items)
    || !(value.next_cursor === null || asNonemptyString(value.next_cursor))) {
    throw contractError("Gateway model catalog is incompatible with API /v1.");
  }
  return { revision: value.revision, items: value.items.map(parseRoute), next_cursor: value.next_cursor };
}

function parseUsage(value: unknown): GatewayUsage {
  if (!isRecord(value) || !["available_usd", "binding_rule", "pending_usd", "official_quota"].every((key) => asNonemptyString(value[key]))) {
    throw contractError("Gateway usage response is incompatible with API /v1.");
  }
  return {
    available_usd: value.available_usd as string,
    binding_rule: value.binding_rule as string,
    pending_usd: value.pending_usd as string,
    official_quota: value.official_quota as string,
  };
}

function nativeError(value: unknown): { message?: string; code?: string; bindingRule?: string; retryable?: boolean; requestId?: string } {
  if (!isRecord(value) || !isRecord(value.error)) return {};
  const error = value.error;
  return {
    message: asNonemptyString(error.message) ? error.message : undefined,
    code: asNonemptyString(error.code) ? error.code : undefined,
    bindingRule: asNonemptyString(error.binding_rule) ? error.binding_rule : undefined,
    retryable: typeof error.retryable === "boolean" ? error.retryable : undefined,
    requestId: asNonemptyString(error.request_id) ? error.request_id : undefined,
  };
}

function statusCode(status: number, code?: string): GatewayErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "idempotency_conflict";
  if (status === 412) return "stale_revision";
  if (status === 422) return "invalid_request";
  if (status === 429) return code === "budget_exhausted" ? "budget_exhausted" : "rate_limited";
  if (status === 503) return "unavailable";
  return "http_error";
}

function statusMessage(code: GatewayErrorCode, status: number): string {
  if (code === "unauthorized") return "Gateway rejected the device credential; reauthenticate.";
  if (code === "forbidden") return "The device is not authorized for this Gateway operation.";
  if (code === "not_found") return "The requested Gateway resource is unavailable.";
  if (code === "idempotency_conflict") return "The request idempotency key conflicts with an earlier request.";
  if (code === "stale_revision") return "The Gateway route is stale; refresh the model catalog.";
  if (code === "invalid_request") return "The Gateway rejected the request contract.";
  if (code === "budget_exhausted") return "The Gateway budget is exhausted.";
  if (code === "rate_limited") return "The Gateway rate limit was reached.";
  if (code === "unavailable") return "The Gateway is temporarily unavailable.";
  return `Gateway request failed with HTTP ${status}.`;
}

export class GatewayClient {
  private readonly origin: string;
  private readonly credentials: GatewayClientOptions["credentials"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly authorizedOperations = new Map<string, Set<string>>();
  private readonly authorizedRoutes = new Map<string, Pick<GatewayRoute, "provider" | "operation">>();

  constructor(options: GatewayClientOptions) {
    const url = parseBaseUrl(options.baseUrl);
    this.origin = url.origin;
    this.credentials = options.credentials;
    this.timeoutMs = options.timeoutMs ?? GATEWAY_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new GatewayError("Gateway timeout must be a positive integer.", { code: "configuration" });
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async readProfile(signal?: AbortSignal): Promise<GatewayHttpResult<GatewayProfile>> {
    return this.get("/me", parseProfile, { signal });
  }

  async listProviders(signal?: AbortSignal): Promise<GatewayHttpResult<GatewayProvider[]>> {
    const result = await this.get("/providers", parseProviders, { signal });
    if (!result.value) throw contractError("Gateway provider response did not contain an authorized provider catalog.");
    this.authorizedOperations.clear();
    this.authorizedRoutes.clear();
    for (const provider of result.value) this.authorizedOperations.set(provider.id, new Set(provider.operations));
    return result;
  }

  async listModels(options: { cursor?: string; etag?: string; signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayModels>> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    const result = await this.request(`/models${query.size ? `?${query}` : ""}`, "GET", undefined, parseModels, {
      signal: options.signal,
      etag: options.etag,
      headers: options.etag ? { "If-None-Match": options.etag } : undefined,
    });
    if (!result.value) return result;
    this.authorizedRoutes.clear();
    for (const route of result.value.items) {
      if (!this.authorizedOperations.get(route.provider)?.has(route.operation)) {
        throw contractError("Gateway model catalog contains an operation not authorized by /v1/providers.");
      }
      this.authorizedRoutes.set(route.route_id, { provider: route.provider, operation: route.operation });
    }
    return result;
  }

  async readUsage(routeId: string, signal?: AbortSignal): Promise<GatewayHttpResult<GatewayUsage>> {
    if (!asNonemptyString(routeId)) throw new GatewayError("A Gateway route ID is required.", { code: "invalid_request" });
    const query = new URLSearchParams({ route_id: routeId });
    return this.get(`/me/usage?${query}`, parseUsage, { signal });
  }

  async infer<T = unknown>(
    provider: string,
    operation: GatewayOperation,
    routeId: string,
    payload: unknown,
    options: GatewayRequestOptions = {},
  ): Promise<GatewayHttpResult<T>> {
    const authorizedRoute = this.authorizedRoutes.get(routeId);
    if (!validProviderId(provider) || !validOperation(operation) || !this.authorizedOperations.get(provider)?.has(operation)
      || authorizedRoute?.provider !== provider || authorizedRoute.operation !== operation) {
      throw new GatewayError("Gateway provider operation is not authorized by the current provider catalog.", { code: "invalid_request" });
    }
    if (!asNonemptyString(routeId)) {
      throw new GatewayError("Gateway route ID is invalid.", { code: "invalid_request" });
    }
    if (!asNonemptyString(options.idempotencyKey)) {
      throw new GatewayError("A pre-registered idempotency key is required.", { code: "invalid_request" });
    }
    const headers: Record<string, string> = {
      "X-Gateway-Route": routeId,
      "Idempotency-Key": options.idempotencyKey,
      "Content-Type": "application/json",
    };
    if (options.stream) headers.Accept = "text/event-stream";
    return this.request(`/inference/${encodeURIComponent(provider)}/${encodeURIComponent(operation)}`, "POST", payload,
      (value) => value as T, { ...options, headers });
  }

  private get<T>(path: string, decode: (value: unknown) => T, options: { signal?: AbortSignal; etag?: string }): Promise<GatewayHttpResult<T>> {
    return this.request(path, "GET", undefined, decode, { ...options, headers: options.etag ? { "If-None-Match": options.etag } : undefined });
  }

  private async request<T>(
    path: string,
    method: "GET" | "POST",
    body: unknown,
    decode: (value: unknown) => T,
    options: { signal?: AbortSignal; etag?: string; headers?: Record<string, string>; stream?: boolean },
  ): Promise<GatewayHttpResult<T>> {
    const url = new URL(`${GATEWAY_API_PREFIX}${path}`, this.origin);
    if (url.origin !== this.origin || !url.pathname.startsWith(`${GATEWAY_API_PREFIX}/`) || url.pathname.includes("//")) {
      throw new GatewayError("Gateway request path is not allowed.", { code: "configuration" });
    }
    if (options.signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled" });
    let encodedBody: string | undefined;
    if (body !== undefined) {
      try {
        encodedBody = JSON.stringify(body);
      } catch (cause) {
        throw new GatewayError("Gateway request body is not valid JSON.", { code: "invalid_request", cause });
      }
    }
    const credential = await this.credentials.resolve();
    if (!asNonemptyString(credential)) throw new GatewayError("Configure a device credential before sending to the Gateway.", { code: "authentication" });
    const requestId = randomUUID();
    const headers = new Headers(options.headers);
    headers.set("Accept", headers.get("Accept") ?? "application/json");
    headers.set("Authorization", `Bearer ${credential}`);
    headers.set("X-Request-ID", requestId);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signals = [timeout];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: encodedBody,
        signal,
        redirect: "manual",
      });
    } catch (cause) {
      if (options.signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId, cause });
      if (timeout.aborted) throw new GatewayError("Gateway request timed out.", { code: "timeout", requestId, cause });
      throw new GatewayError("Gateway request failed before receiving a response.", { code: "network", requestId, cause });
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      throw new GatewayError("Gateway redirects are not followed; verify the configured origin.", { code: "redirect", status: response.status, requestId });
    }
    if (response.status === 304) {
      return { value: undefined, requestId, etag: response.headers.get("etag") ?? options.etag, notModified: true };
    }
    if (!response.ok) {
      const parsed = await response.json().catch((cause) => {
        if (options.signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId, cause });
        if (timeout.aborted) throw new GatewayError("Gateway request timed out.", { code: "timeout", requestId, cause });
        return undefined;
      }) as unknown;
      const native = nativeError(parsed);
      const code = statusCode(response.status, native.code);
      throw new GatewayError(statusMessage(code, response.status), {
        code,
        status: response.status,
        requestId: native.requestId ?? response.headers.get("x-request-id") ?? requestId,
        retryAfter: response.headers.get("retry-after") ?? undefined,
        retryable: native.retryable,
        bindingRule: native.bindingRule,
        nativeCode: native.code,
        nativeMessage: native.message,
      });
    }
    if (options.stream) {
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream") || !response.body) {
        throw contractError("Gateway stream response did not use text/event-stream.");
      }
      return { value: response.body as T, requestId: response.headers.get("x-request-id") ?? requestId, etag: response.headers.get("etag") ?? undefined };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (cause) {
      if (options.signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId, cause });
      if (timeout.aborted) throw new GatewayError("Gateway request timed out.", { code: "timeout", requestId, cause });
      throw contractError("Gateway returned an invalid JSON response for API /v1.", cause);
    }
    return { value: decode(parsed), requestId: response.headers.get("x-request-id") ?? requestId, etag: response.headers.get("etag") ?? undefined };
  }
}
