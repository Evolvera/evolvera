import { randomUUID } from "node:crypto";
import {
  GATEWAY_API_PREFIX,
  GATEWAY_TIMEOUT_MS,
  type GatewayClientOptions,
  type GatewayFieldState,
  type GatewayHttpResult,
  type GatewayJobCancelResult,
  type GatewayJobEvent,
  type GatewayJobEventsResult,
  type GatewayJobState,
  type GatewayModels,
  type GatewayOfficialQuota,
  type GatewayOperation,
  type GatewayProfile,
  type GatewayProvider,
  type GatewayProvidersPage,
  type GatewayRequestOptions,
  type GatewayRequestStatus,
  type GatewayRoute,
  type GatewayUsage,
  type GatewayUsageWindowState,
} from "./contract.js";
import { GATEWAY_ORIGIN_ERROR, parseGatewayOrigin } from "./origin.js";

/** Hard bounds for catalog pagination; exceeding them invalidates the whole response. */
export const GATEWAY_CATALOG_MAX_PAGES = 200;
export const GATEWAY_CATALOG_MAX_ITEMS = 20_000;
/** Maximum items accepted in a single catalog page, checked before mapping every item. */
export const GATEWAY_CATALOG_MAX_PAGE_ITEMS = 2_000;
/** Maximum encoded catalog response size read for /v1/providers and /v1/models pages (8 MiB). */
export const GATEWAY_CATALOG_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const GATEWAY_USAGE_MAX_RESPONSE_BYTES = 256 * 1024;
export const GATEWAY_ERROR_MAX_RESPONSE_BYTES = 64 * 1024;
const GATEWAY_USAGE_MAX_FIELD = 256;
const GATEWAY_USAGE_MAX_RULE = 200;
const GATEWAY_USAGE_MAX_TIMESTAMP = 64;
const GATEWAY_DECIMAL_TEXT = /^-?(?:0|[1-9]\d{0,29})(?:\.\d{1,30})?$/;
const GATEWAY_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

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
  readonly nextRelease?: string;
  readonly nativeCode?: string;
  readonly nativeMessage?: string;

  constructor(message: string, options: {
    code: GatewayErrorCode;
    status?: number;
    requestId?: string;
    retryAfter?: string;
    retryable?: boolean;
    bindingRule?: string;
    nextRelease?: string;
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
    this.nextRelease = options.nextRelease;
    this.nativeCode = options.nativeCode;
    this.nativeMessage = options.nativeMessage;
  }
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseBaseUrl(value: string, allowLoopback: boolean): URL {
  try {
    return parseGatewayOrigin(value, { allowLoopback });
  } catch (cause) {
    throw new GatewayError(cause instanceof Error && cause.message ? cause.message : GATEWAY_ORIGIN_ERROR, { code: "configuration", cause });
  }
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

function parseRevision(value: unknown): string | undefined {
  if (asNonemptyString(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function contractError(message: string, cause?: unknown): GatewayError {
  return new GatewayError(message, { code: "invalid_contract", cause });
}

function parseProfile(value: unknown): GatewayProfile {
  if (!isRecord(value)) throw contractError("Gateway profile response is not a JSON object; check API /v1 compatibility.");
  return value;
}

function parseProvider(value: unknown): GatewayProvider {
  if (!isRecord(value) || !validProviderId(value.id) || !asNonemptyString(value.health) || !Array.isArray(value.operations)
    || !value.operations.every(validOperation) || (value.name !== undefined && !asNonemptyString(value.name))) {
    throw contractError("Gateway provider response is incompatible with API /v1.");
  }
  return {
    id: value.id,
    health: value.health,
    operations: value.operations,
    ...(value.name !== undefined ? { name: value.name } : {}),
  };
}

function parseProvidersPage(value: unknown): GatewayProvidersPage {
  if (!isRecord(value) || !Array.isArray(value.providers) || !(value.next_cursor === null || asNonemptyString(value.next_cursor))) {
    throw contractError("Gateway provider response is incompatible with API /v1.");
  }
  const revision = parseRevision(value.revision);
  if (!revision) throw contractError("Gateway provider response is incompatible with API /v1.");
  if (value.providers.length > GATEWAY_CATALOG_MAX_PAGE_ITEMS) {
    throw contractError(`Gateway provider catalog page exceeded the maximum of ${GATEWAY_CATALOG_MAX_PAGE_ITEMS} items.`);
  }
  return { revision, providers: value.providers.map(parseProvider), next_cursor: value.next_cursor };
}

function parseFieldState(value: unknown, field: string): GatewayFieldState | boolean {
  if (typeof value === "boolean") return value;
  if (value === "confirmed" || value === "unsupported" || value === "unknown") return value;
  throw contractError(`Gateway model catalog has an invalid "${field}" field.`);
}

function parseLimits(value: unknown): Readonly<Record<string, number | string | boolean | null>> {
  if (!isRecord(value)) throw contractError("Gateway model catalog has an invalid \"limits\" field.");
  const limits: Record<string, number | string | boolean | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || typeof entry === "number" || typeof entry === "string" || typeof entry === "boolean") {
      limits[key] = entry;
    } else {
      throw contractError("Gateway model catalog has an invalid \"limits\" field.");
    }
  }
  return limits;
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
  if ((value.name !== undefined && !asNonemptyString(value.name))
    || (value.variant !== undefined && !asNonemptyString(value.variant))
    || (value.status !== undefined && !asNonemptyString(value.status))
    || (value.tiers !== undefined && (!Array.isArray(value.tiers) || !value.tiers.every(asNonemptyString)))) {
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
    ...(value.name !== undefined ? { name: value.name } : {}),
    ...(value.variant !== undefined ? { variant: value.variant } : {}),
    ...(value.status !== undefined ? { status: value.status } : {}),
    ...(value.tools !== undefined ? { tools: parseFieldState(value.tools, "tools") } : {}),
    ...(value.streaming !== undefined ? { streaming: parseFieldState(value.streaming, "streaming") } : {}),
    ...(value.tiers !== undefined ? { tiers: value.tiers as string[] } : {}),
    ...(value.cache_read !== undefined ? { cache_read: parseFieldState(value.cache_read, "cache_read") } : {}),
    ...(value.cache_write !== undefined ? { cache_write: parseFieldState(value.cache_write, "cache_write") } : {}),
    ...(value.limits !== undefined ? { limits: parseLimits(value.limits) } : {}),
  };
}

function parseModelsPage(value: unknown): GatewayModels {
  if (!isRecord(value) || !Array.isArray(value.items)
    || !(value.next_cursor === null || asNonemptyString(value.next_cursor))) {
    throw contractError("Gateway model catalog is incompatible with API /v1.");
  }
  const revision = parseRevision(value.revision);
  if (!revision) throw contractError("Gateway model catalog is incompatible with API /v1.");
  if (value.items.length > GATEWAY_CATALOG_MAX_PAGE_ITEMS) {
    throw contractError(`Gateway model catalog page exceeded the maximum of ${GATEWAY_CATALOG_MAX_PAGE_ITEMS} items.`);
  }
  return { revision, items: value.items.map(parseRoute), next_cursor: value.next_cursor };
}

function usageFieldError(field: string): never {
  throw contractError(`Gateway usage response has an invalid "${field}" field.`);
}

/** Maximum encoded recovery metadata body accepted from the Gateway (256 KiB). */
export const GATEWAY_RECOVERY_MAX_BODY_BYTES = 256 * 1024;

function parseRecoveryStatusText(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(value)) {
    throw contractError(`Gateway recovery response has an invalid "${field}" field.`);
  }
  return value;
}

function parseRecoveryCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000) {
    throw contractError(`Gateway recovery response has an invalid "${field}" field.`);
  }
  return value;
}

function parseRecoveryMeta(value: unknown): { status: string; retry: number; maxRetries: number; resumeSupported: boolean; id?: string; recoveryStage?: string | null } {
  if (!isRecord(value)) throw contractError("Gateway recovery response is not a JSON object.");
  const status = parseRecoveryStatusText(value.status, "status");
  const retry = parseRecoveryCount(value.retry, "retry");
  const maxRetries = parseRecoveryCount(value.max_retries, "max_retries");
  if (typeof value.resume_supported !== "boolean") throw contractError("Gateway recovery response has an invalid \"resume_supported\" field.");
  if (value.id !== undefined && !asNonemptyString(value.id)) throw contractError("Gateway recovery response has an invalid \"id\" field.");
  if (value.recovery_stage !== undefined && value.recovery_stage !== null && !asNonemptyString(value.recovery_stage)) {
    throw contractError("Gateway recovery response has an invalid \"recovery_stage\" field.");
  }
  return {
    status,
    retry,
    maxRetries,
    resumeSupported: value.resume_supported,
    ...(typeof value.id === "string" ? { id: value.id } : {}),
    ...(value.recovery_stage !== undefined ? { recoveryStage: value.recovery_stage as string | null } : {}),
  };
}

function parseRequestStatus(value: unknown): GatewayRequestStatus {
  return parseRecoveryMeta(value);
}

function parseJobEvent(value: unknown): GatewayJobEvent {
  if (!isRecord(value) || typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence) || value.sequence < 1
    || typeof value.eventId !== "string" || !asNonemptyString(value.eventId) || value.eventId.length > 200
    || typeof value.eventType !== "string" || !asNonemptyString(value.eventType) || value.eventType.length > 200
    || !(value.cursor === null || (typeof value.cursor === "string" && value.cursor.length <= 500))
    || !Array.isArray(value.toolCallIds) || !value.toolCallIds.every((item) => typeof item === "string" && item.length <= 200)
    || typeof value.confirmed !== "boolean") {
    throw contractError("Gateway job event is incompatible with API /v1.");
  }
  return {
    sequence: value.sequence,
    eventId: value.eventId,
    eventType: value.eventType,
    cursor: value.cursor,
    toolCallIds: value.toolCallIds as string[],
    confirmed: value.confirmed,
  };
}

function parseJobEvents(value: unknown): GatewayJobEvent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > GATEWAY_CATALOG_MAX_PAGE_ITEMS) throw contractError("Gateway job events are incompatible with API /v1.");
  return value.map(parseJobEvent);
}

function parseJobState(value: unknown): GatewayJobState {
  const meta = parseRecoveryMeta(value);
  if (!isRecord(value) || !(value.remote_cursor === null || (typeof value.remote_cursor === "string" && value.remote_cursor.length <= 500))) {
    throw contractError("Gateway job state is incompatible with API /v1.");
  }
  return { ...meta, remoteCursor: value.remote_cursor, events: parseJobEvents(value.events) };
}

function parseJobCancelResult(value: unknown): GatewayJobCancelResult {
  if (!isRecord(value)) throw contractError("Gateway cancellation response is not a JSON object.");
  const status = parseRecoveryStatusText(value.status, "status");
  return { status, pending: value.pending === true, confirmed: value.confirmed === true };
}

function parseJobEventsEnvelope(value: unknown): { status: string; resumeSupported: boolean; pending: boolean; events: GatewayJobEvent[] } {
  if (!isRecord(value)) throw contractError("Gateway job events response is not a JSON object.");
  const status = parseRecoveryStatusText(value.status, "status");
  if (typeof value.resume_supported !== "boolean") throw contractError("Gateway job events response has an invalid \"resume_supported\" field.");
  return { status, resumeSupported: value.resume_supported, pending: value.pending === true, events: parseJobEvents(value.events) };
}

function usageText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\x00-\x1f\x7f]/.test(value)) usageFieldError(field);
  return value;
}

function optionalUsageText(value: unknown, field: string, max = GATEWAY_USAGE_MAX_FIELD): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return usageText(value, field, max);
}

function nullableUsageText(value: unknown, field: string, max = GATEWAY_USAGE_MAX_FIELD): string | null {
  if (value === null) return null;
  return usageText(value, field, max);
}

function optionalDecimalText(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 64 || !GATEWAY_DECIMAL_TEXT.test(value)) usageFieldError(field);
  return value;
}

function nullableDecimalText(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 64 || !GATEWAY_DECIMAL_TEXT.test(value)) usageFieldError(field);
  return value;
}

function optionalTimestamp(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > GATEWAY_USAGE_MAX_TIMESTAMP || !GATEWAY_ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
    usageFieldError(field);
  }
  return value;
}

function quotaNumber(value: unknown, field: string): string | number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) usageFieldError(field);
    return value;
  }
  if (typeof value === "string" && value.length <= 64 && (GATEWAY_DECIMAL_TEXT.test(value) || /^\d{1,30}(?:\.\d{1,30})?%$/.test(value))) return value;
  return usageFieldError(field);
}

function parseOfficialQuota(value: unknown): GatewayOfficialQuota | string | null {
  if (value === null) return null;
  if (typeof value === "string") return usageText(value, "official_quota", 128);
  if (!isRecord(value)) return usageFieldError("official_quota");
  const quota: GatewayOfficialQuota = {};
  const source = optionalUsageText(value.source, "official_quota.source", 128);
  if (source !== undefined) quota.source = source;
  const unit = optionalUsageText(value.unit, "official_quota.unit", 64);
  if (unit !== undefined) quota.unit = unit;
  const group = optionalUsageText(value.group, "official_quota.group", 128);
  if (group !== undefined) quota.group = group;
  const used = quotaNumber(value.used, "official_quota.used");
  if (used !== undefined) quota.used = used;
  const remaining = quotaNumber(value.remaining, "official_quota.remaining");
  if (remaining !== undefined) quota.remaining = remaining;
  const resetAt = optionalTimestamp(value.reset_at, "official_quota.reset_at");
  if (resetAt !== undefined) quota.reset_at = resetAt;
  const observedAt = optionalTimestamp(value.observed_at, "official_quota.observed_at");
  if (observedAt !== undefined) quota.observed_at = observedAt;
  const validUntil = optionalTimestamp(value.valid_until, "official_quota.valid_until");
  if (validUntil !== undefined) quota.valid_until = validUntil;
  const status = optionalUsageText(value.status, "official_quota.status", 32);
  if (status !== undefined) quota.status = status;
  const quality = optionalUsageText(value.quality, "official_quota.quality", 32);
  if (quality !== undefined) quota.quality = quality;
  return quota;
}

function parseUsageWindow(value: unknown, field: string): GatewayUsageWindowState | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isRecord(value)) return usageFieldError(field);
  const window: GatewayUsageWindowState = {};
  const used = optionalDecimalText(value.used, `${field}.used`);
  if (used !== undefined) window.used = used;
  const reserved = optionalDecimalText(value.reserved, `${field}.reserved`);
  if (reserved !== undefined) window.reserved = reserved;
  const free = optionalDecimalText(value.free, `${field}.free`);
  if (free !== undefined) window.free = free;
  const limitingRule = optionalUsageText(value.limitingRule, `${field}.limitingRule`, GATEWAY_USAGE_MAX_RULE);
  if (limitingRule !== undefined) window.limitingRule = limitingRule;
  const resetsAt = optionalTimestamp(value.resetsAt, `${field}.resetsAt`);
  if (resetsAt !== undefined) window.resetsAt = resetsAt;
  const quality = optionalUsageText(value.quality, `${field}.quality`, 32);
  if (quality !== undefined) window.quality = quality;
  return window;
}

function parseUnavailable(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) return usageFieldError("unavailable");
  return value.map((entry, index) => usageText(entry, `unavailable[${index}]`, 64));
}

function parseUsage(value: unknown): GatewayUsage {
  if (!isRecord(value) || !("available_usd" in value) || !("binding_rule" in value) || !("pending_usd" in value) || !("official_quota" in value)) {
    throw contractError("Gateway usage response is incompatible with API /v1.");
  }
  const usage: GatewayUsage = {
    available_usd: nullableDecimalText(value.available_usd, "available_usd"),
    binding_rule: nullableUsageText(value.binding_rule, "binding_rule", GATEWAY_USAGE_MAX_RULE),
    pending_usd: nullableDecimalText(value.pending_usd, "pending_usd"),
    official_quota: parseOfficialQuota(value.official_quota),
  };
  const routeId = optionalUsageText(value.route_id, "route_id", GATEWAY_USAGE_MAX_RULE);
  if (routeId !== undefined) { if (routeId === null) usageFieldError("route_id"); usage.route_id = routeId; }
  const reason = optionalUsageText(value.official_quota_reason, "official_quota_reason", 128);
  if (reason !== undefined) usage.official_quota_reason = reason;
  for (const key of ["used_usd", "reserved_usd", "monthly_used_usd", "monthly_cap_usd", "weekly_used_usd", "weekly_cap_usd"] as const) {
    const parsed = optionalDecimalText(value[key], key);
    if (parsed !== undefined) usage[key] = parsed;
  }
  for (const key of ["next_release", "reset_at", "as_of"] as const) {
    const parsed = optionalTimestamp(value[key], key);
    if (parsed !== undefined) usage[key] = parsed;
  }
  const timezone = optionalUsageText(value.timezone, "timezone", 64);
  if (timezone !== undefined) usage.timezone = timezone;
  const quality = optionalUsageText(value.quality, "quality", 32);
  if (quality !== undefined) usage.quality = quality;
  const unavailable = parseUnavailable(value.unavailable);
  if (unavailable !== undefined) usage.unavailable = unavailable;
  for (const key of ["usage", "tokens", "concurrency"] as const) {
    const parsed = parseUsageWindow(value[key], key);
    if (parsed !== undefined) usage[key] = parsed;
  }
  return usage;
}

function nativeError(value: unknown): { message?: string; code?: string; bindingRule?: string; nextRelease?: string; retryable?: boolean; requestId?: string } {
  if (!isRecord(value) || !isRecord(value.error)) return {};
  const error = value.error;
  const nextRelease = asNonemptyString(error.next_release) && error.next_release.length <= 64 && !/[\x00-\x1f\x7f]/.test(error.next_release)
    ? error.next_release
    : undefined;
  return {
    message: asNonemptyString(error.message) ? error.message : undefined,
    code: asNonemptyString(error.code) ? error.code : undefined,
    bindingRule: asNonemptyString(error.binding_rule) ? error.binding_rule : undefined,
    nextRelease,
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

export function gatewayErrorFromHttp(status: number, parsed: unknown, headers: Headers, fallbackRequestId: string): GatewayError {
  const native = nativeError(parsed);
  const code = statusCode(status, native.code);
  return new GatewayError(statusMessage(code, status), {
    code,
    status,
    requestId: native.requestId ?? headers.get("x-request-id") ?? fallbackRequestId,
    retryAfter: headers.get("retry-after") ?? undefined,
    retryable: native.retryable,
    bindingRule: native.bindingRule,
    nextRelease: native.nextRelease,
    nativeCode: native.code,
    nativeMessage: native.message,
  });
}

async function readJsonResponse(
  response: Response,
  options: { cap?: number; label: string; timeout: AbortSignal; signal?: AbortSignal; requestId: string },
): Promise<unknown> {
  const { cap } = options;
  try {
    if (cap !== undefined) {
      const declared = response.headers.get("content-length");
      if (declared !== null && declared.trim() !== "") {
        const declaredBytes = Number(declared);
        if (Number.isFinite(declaredBytes) && declaredBytes > cap) {
          await response.body?.cancel().catch(() => undefined);
          throw contractError(`Gateway ${options.label} response exceeded the maximum of ${cap} bytes.`);
        }
      }
      const parts: string[] = [];
      const decoder = new TextDecoder();
      if (response.body) {
        const reader = response.body.getReader();
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > cap) {
              await reader.cancel().catch(() => undefined);
              throw contractError(`Gateway ${options.label} response exceeded the maximum of ${cap} bytes.`);
            }
            parts.push(decoder.decode(value, { stream: true }));
          }
        } finally {
          reader.releaseLock();
        }
      }
      parts.push(decoder.decode());
      return JSON.parse(parts.join("")) as unknown;
    }
    return await response.json();
  } catch (cause) {
    if (cause instanceof GatewayError) throw cause;
    if (options.signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId: options.requestId, cause });
    if (options.timeout.aborted) throw new GatewayError("Gateway request timed out.", { code: "timeout", requestId: options.requestId, cause });
    throw contractError("Gateway returned an invalid JSON response for API /v1.", cause);
  }
}

function sameProviderScope(left: GatewayProvider, right: GatewayProvider): boolean {
  return left.health === right.health
    && left.name === right.name
    && left.operations.length === right.operations.length
    && [...left.operations].sort().join("\0") === [...right.operations].sort().join("\0");
}

async function readBoundedRecoveryJson(response: Response, requestId: string, timeout: AbortSignal, signal?: AbortSignal): Promise<unknown> {
  if (!response.body) return undefined;
  const declared = response.headers.get("content-length");
  if (declared !== null && declared.trim() !== "") {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > GATEWAY_RECOVERY_MAX_BODY_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw contractError(`Gateway recovery response exceeded the maximum of ${GATEWAY_RECOVERY_MAX_BODY_BYTES} bytes.`);
    }
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  const abortListener = () => cancel();
  signal?.addEventListener("abort", abortListener, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId });
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > GATEWAY_RECOVERY_MAX_BODY_BYTES) {
        cancel();
        throw contractError(`Gateway recovery response exceeded the maximum of ${GATEWAY_RECOVERY_MAX_BODY_BYTES} bytes.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (cause) {
    if (cause instanceof GatewayError) throw cause;
    if (signal?.aborted) throw new GatewayError("Gateway request was cancelled.", { code: "cancelled", requestId, cause });
    if (timeout.aborted) throw new GatewayError("Gateway request timed out.", { code: "timeout", requestId, cause });
    throw contractError("Gateway returned an invalid JSON recovery response.", cause);
  } finally {
    signal?.removeEventListener("abort", abortListener);
    reader.releaseLock();
  }
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw contractError("Gateway returned an invalid JSON recovery response.", cause);
  }
}

export class GatewayClient {
  private readonly origin: string;
  private readonly credentials: GatewayClientOptions["credentials"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly authorizedOperations = new Map<string, Set<string>>();
  private readonly authorizedRoutes = new Map<string, Pick<GatewayRoute, "provider" | "operation">>();

  constructor(options: GatewayClientOptions) {
    const url = parseBaseUrl(options.baseUrl, options.allowLoopback ?? false);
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

  /** Seed the catalog scope when `/v1/providers` answered 304 for the same profile and revision. */
  applyAuthorizedProviders(providers: readonly GatewayProvider[]): void {
    this.authorizedOperations.clear();
    this.authorizedRoutes.clear();
    for (const provider of providers) this.authorizedOperations.set(provider.id, new Set(provider.operations));
  }

  async listProviders(options: { etag?: string; signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayProvider[]>> {
    const providers = new Map<string, GatewayProvider>();
    const visitedCursors = new Set<string>();
    let revision: string | undefined;
    let cursor: string | undefined;
    let first = true;
    let firstEtag: string | undefined;
    let requestId = "";
    let pages = 0;
    while (true) {
      if (pages >= GATEWAY_CATALOG_MAX_PAGES) {
        throw contractError(`Gateway provider catalog exceeded the maximum of ${GATEWAY_CATALOG_MAX_PAGES} pages.`);
      }
      pages += 1;
      const query = new URLSearchParams();
      if (cursor) query.set("cursor", cursor);
      const result = await this.request(`/providers${query.toString() ? `?${query}` : ""}`, "GET", undefined, parseProvidersPage, {
        signal: options.signal,
        headers: first && options.etag ? { "If-None-Match": options.etag } : undefined,
        maxResponseBytes: GATEWAY_CATALOG_MAX_RESPONSE_BYTES,
      });
      requestId = result.requestId;
      if (result.notModified) {
        if (!first || options.etag === undefined) throw contractError("Gateway provider catalog returned 304 without a conditional request.");
        return { value: undefined, requestId, etag: result.etag ?? options.etag, notModified: true };
      }
      const page = result.value!;
      if (first) {
        revision = page.revision;
        firstEtag = result.etag;
      } else if (page.revision !== revision) {
        throw contractError("Gateway provider catalog changed revision during pagination.");
      }
      for (const provider of page.providers) {
        const existing = providers.get(provider.id);
        if (existing) {
          if (!sameProviderScope(existing, provider)) {
            throw contractError("Gateway provider catalog repeated a provider with conflicting scope.");
          }
          continue;
        }
        providers.set(provider.id, provider);
        if (providers.size > GATEWAY_CATALOG_MAX_ITEMS) {
          throw contractError(`Gateway provider catalog exceeded the maximum of ${GATEWAY_CATALOG_MAX_ITEMS} items.`);
        }
      }
      if (page.next_cursor === null) break;
      if (visitedCursors.has(page.next_cursor)) {
        throw contractError("Gateway provider catalog pagination repeated a cursor (did not advance).");
      }
      visitedCursors.add(page.next_cursor);
      cursor = page.next_cursor;
      first = false;
    }
    const list = [...providers.values()];
    this.applyAuthorizedProviders(list);
    return { value: list, requestId, etag: firstEtag, revision };
  }

  async listModels(options: { etag?: string; signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayModels>> {
    const items: GatewayRoute[] = [];
    const seen = new Map<string, GatewayRoute>();
    const visitedCursors = new Set<string>();
    let revision: string | undefined;
    let cursor: string | undefined;
    let first = true;
    let firstEtag: string | undefined;
    let requestId = "";
    let pages = 0;
    while (true) {
      if (pages >= GATEWAY_CATALOG_MAX_PAGES) {
        throw contractError(`Gateway model catalog exceeded the maximum of ${GATEWAY_CATALOG_MAX_PAGES} pages.`);
      }
      pages += 1;
      const query = new URLSearchParams();
      if (cursor) query.set("cursor", cursor);
      const result = await this.request(`/models${query.toString() ? `?${query}` : ""}`, "GET", undefined, parseModelsPage, {
        signal: options.signal,
        headers: first && options.etag ? { "If-None-Match": options.etag } : undefined,
        maxResponseBytes: GATEWAY_CATALOG_MAX_RESPONSE_BYTES,
      });
      requestId = result.requestId;
      if (result.notModified) {
        if (!first || options.etag === undefined) throw contractError("Gateway model catalog returned 304 without a conditional request.");
        return { value: undefined, requestId, etag: result.etag ?? options.etag, notModified: true };
      }
      const page = result.value!;
      if (first) {
        revision = page.revision;
        firstEtag = result.etag;
      } else if (page.revision !== revision) {
        throw contractError("Gateway model catalog changed revision during pagination.");
      }
      for (const route of page.items) {
        if (!this.authorizedOperations.get(route.provider)?.has(route.operation)) {
          throw contractError("Gateway model catalog contains an operation not authorized by /v1/providers.");
        }
        const identity = `${route.provider}\0${route.operation}\0${route.route_id}`;
        const existing = seen.get(identity);
        if (existing) {
          if (JSON.stringify(existing) !== JSON.stringify(route)) {
            throw contractError("Gateway model catalog repeated a route with conflicting content.");
          }
          continue;
        }
        const routeConflict = seen.get(`route-id\0${route.route_id}`);
        if (routeConflict && (routeConflict.provider !== route.provider || routeConflict.operation !== route.operation)) {
          throw contractError("Gateway model catalog reused a route identifier for another operation.");
        }
        seen.set(identity, route);
        seen.set(`route-id\0${route.route_id}`, route);
        items.push(route);
        if (items.length > GATEWAY_CATALOG_MAX_ITEMS) {
          throw contractError(`Gateway model catalog exceeded the maximum of ${GATEWAY_CATALOG_MAX_ITEMS} items.`);
        }
      }
      if (page.next_cursor === null) break;
      if (visitedCursors.has(page.next_cursor)) {
        throw contractError("Gateway model catalog pagination repeated a cursor (did not advance).");
      }
      visitedCursors.add(page.next_cursor);
      cursor = page.next_cursor;
      first = false;
    }
    this.authorizedRoutes.clear();
    for (const route of items) {
      this.authorizedRoutes.set(route.route_id, { provider: route.provider, operation: route.operation });
    }
    return { value: { revision: revision!, items, next_cursor: null }, requestId, etag: firstEtag, revision };
  }

  async readUsage(routeId: string, signal?: AbortSignal): Promise<GatewayHttpResult<GatewayUsage>> {
    if (!asNonemptyString(routeId)) throw new GatewayError("A Gateway route ID is required.", { code: "invalid_request" });
    const query = new URLSearchParams({ route_id: routeId });
    return this.get(`/me/usage?${query}`, parseUsage, { signal, maxResponseBytes: GATEWAY_USAGE_MAX_RESPONSE_BYTES, responseLabel: "usage" });
  }

  async readRequest(requestId: string, options: { signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayRequestStatus>> {
    if (!asNonemptyString(requestId) || requestId.length > 200) {
      throw new GatewayError("A Gateway request ID is required.", { code: "invalid_request" });
    }
    return this.request(`/requests/${encodeURIComponent(requestId)}`, "GET", undefined, parseRequestStatus, options);
  }

  async readRequestByKey(idempotencyKey: string, options: { signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayRequestStatus>> {
    if (!asNonemptyString(idempotencyKey) || idempotencyKey.length > 200) {
      throw new GatewayError("An Idempotency-Key is required to look up a Gateway request.", { code: "invalid_request" });
    }
    return this.request("/requests/by-key", "GET", undefined, parseRequestStatus, {
      ...options,
      headers: { "Idempotency-Key": idempotencyKey },
    });
  }

  async readJob(jobId: string, options: { signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayJobState>> {
    if (!asNonemptyString(jobId) || jobId.length > 200) {
      throw new GatewayError("A Gateway job ID is required.", { code: "invalid_request" });
    }
    return this.request(`/jobs/${encodeURIComponent(jobId)}`, "GET", undefined, parseJobState, options);
  }

  async readJobEvents(jobId: string, after: number, options: { signal?: AbortSignal } = {}): Promise<GatewayJobEventsResult> {
    if (!asNonemptyString(jobId) || jobId.length > 200) {
      throw new GatewayError("A Gateway job ID is required.", { code: "invalid_request" });
    }
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new GatewayError("A Gateway job event cursor must be a non-negative integer.", { code: "invalid_request" });
    }
    const query = new URLSearchParams({ after: String(after) });
    const { response, requestId, timeout } = await this.send(`/jobs/${encodeURIComponent(jobId)}/events?${query}`, "GET", undefined, {
      ...(options.signal ? { signal: options.signal } : {}),
      headers: { Accept: "application/json, text/event-stream" },
    });
    if (response.status !== 200 && response.status !== 202 && response.status !== 409) {
      const parsed = await readBoundedRecoveryJson(response, requestId, timeout, options.signal);
      throw gatewayErrorFromHttp(response.status, parsed, response.headers, requestId);
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.status === 200 && contentType.includes("text/event-stream")) {
      if (!response.body) throw contractError("Gateway job events stream had no body.");
      const recoveryStage = response.headers.get("x-gateway-recovery") ?? undefined;
      return { kind: "stream", body: response.body, requestId: response.headers.get("x-request-id") ?? requestId, status: response.status, ...(recoveryStage ? { recoveryStage } : {}) };
    }
    const parsed = await readBoundedRecoveryJson(response, requestId, timeout, options.signal);
    const envelope = parseJobEventsEnvelope(parsed);
    const id = response.headers.get("x-request-id") ?? requestId;
    if (response.status === 202 || envelope.pending) {
      return { kind: "cancel-pending", requestId: id, status: envelope.status, resumeSupported: envelope.resumeSupported };
    }
    if (response.status === 409 || envelope.status === "uncertain") {
      return { kind: "uncertain", requestId: id, status: envelope.status, resumeSupported: envelope.resumeSupported, events: envelope.events };
    }
    return { kind: "terminal", requestId: id, status: envelope.status, resumeSupported: envelope.resumeSupported, events: envelope.events };
  }

  async cancelJob(jobId: string, reason: string, options: { signal?: AbortSignal } = {}): Promise<GatewayHttpResult<GatewayJobCancelResult>> {
    if (!asNonemptyString(jobId) || jobId.length > 200) {
      throw new GatewayError("A Gateway job ID is required.", { code: "invalid_request" });
    }
    if (!asNonemptyString(reason) || reason.length > 256) {
      throw new GatewayError("A Gateway cancellation reason is required.", { code: "invalid_request" });
    }
    return this.request(`/jobs/${encodeURIComponent(jobId)}/cancel`, "POST", { reason }, parseJobCancelResult, {
      ...options,
      acceptStatuses: [409],
    });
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

  private get<T>(path: string, decode: (value: unknown) => T, options: { signal?: AbortSignal; etag?: string; maxResponseBytes?: number; responseLabel?: string }): Promise<GatewayHttpResult<T>> {
    return this.request(path, "GET", undefined, decode, { ...options, headers: options.etag ? { "If-None-Match": options.etag } : undefined });
  }

  private async send(
    path: string,
    method: "GET" | "POST",
    body: unknown,
    options: { signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<{ response: Response; requestId: string; timeout: AbortSignal }> {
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
    return { response, requestId, timeout };
  }

  private async request<T>(
    path: string,
    method: "GET" | "POST",
    body: unknown,
    decode: (value: unknown) => T,
    options: { signal?: AbortSignal; etag?: string; headers?: Record<string, string>; stream?: boolean; maxResponseBytes?: number; responseLabel?: string; acceptStatuses?: readonly number[] },
  ): Promise<GatewayHttpResult<T>> {
    const { response, requestId, timeout } = await this.send(path, method, body, options);
    if (response.status === 304) {
      return { value: undefined, requestId, etag: response.headers.get("etag") ?? options.etag, notModified: true };
    }
    if (!response.ok && !options.acceptStatuses?.includes(response.status)) {
      const parsed = await readJsonResponse(response, {
        cap: GATEWAY_ERROR_MAX_RESPONSE_BYTES,
        label: "error",
        timeout,
        signal: options.signal,
        requestId,
      }).catch((cause) => {
        if (cause instanceof GatewayError && (cause.code === "cancelled" || cause.code === "timeout")) throw cause;
        return undefined;
      }) as unknown;
      throw gatewayErrorFromHttp(response.status, parsed, response.headers, requestId);
    }
    if (options.stream) {
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream") || !response.body) {
        throw contractError("Gateway stream response did not use text/event-stream.");
      }
      return { value: response.body as T, requestId: response.headers.get("x-request-id") ?? requestId, etag: response.headers.get("etag") ?? undefined };
    }
    const parsed = await readJsonResponse(response, {
      ...(options.maxResponseBytes !== undefined ? { cap: options.maxResponseBytes } : {}),
      label: options.responseLabel ?? "catalog",
      timeout,
      signal: options.signal,
      requestId,
    });
    return { value: decode(parsed), requestId: response.headers.get("x-request-id") ?? requestId, etag: response.headers.get("etag") ?? undefined };
  }
}
