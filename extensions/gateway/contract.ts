export const GATEWAY_API_PREFIX = "/v1";
export const GATEWAY_COMMAND = "gateway";
export const GATEWAY_ENV_URL = "PI_GATEWAY_URL";
export const GATEWAY_TIMEOUT_MS = 10_000;
export const GATEWAY_PROVIDER_ID = "gateway";

export type GatewayOperation = string;
export type GatewayProfile = Readonly<Record<string, unknown>>;

export interface GatewayProvider {
  id: string;
  name?: string;
  health: string;
  operations: readonly GatewayOperation[];
}

export interface GatewayProvidersPage {
  revision: string;
  providers: readonly GatewayProvider[];
  next_cursor: string | null;
}

export type GatewayFieldState = "confirmed" | "unsupported" | "unknown";

export interface GatewayRoute {
  route_id: string;
  provider: string;
  model: string;
  name?: string;
  variant?: string;
  operation: GatewayOperation;
  context: number;
  max_output: number;
  input: readonly string[];
  efforts: readonly string[];
  fast: boolean;
  persistent: boolean;
  status?: string;
  tools?: GatewayFieldState | boolean;
  streaming?: GatewayFieldState | boolean;
  tiers?: readonly string[];
  cache_read?: GatewayFieldState | boolean;
  cache_write?: GatewayFieldState | boolean;
  limits?: Readonly<Record<string, number | string | boolean | null>>;
}

export interface GatewayModels {
  revision: string;
  items: readonly GatewayRoute[];
  next_cursor: string | null;
}

export type GatewayUsageMeasurement = "measured" | "derived" | "estimated" | "absent";

export interface GatewayOfficialQuota {
  source?: string | null;
  unit?: string | null;
  group?: string | null;
  used?: string | number | null;
  remaining?: string | number | null;
  reset_at?: string | null;
  observed_at?: string | null;
  valid_until?: string | null;
  status?: string | null;
  quality?: string | null;
}

export interface GatewayUsageWindowState {
  used?: string | null;
  reserved?: string | null;
  free?: string | null;
  limitingRule?: string | null;
  resetsAt?: string | null;
  quality?: string | null;
}

export interface GatewayUsage {
  route_id?: string;
  available_usd: string | null;
  binding_rule: string | null;
  pending_usd: string | null;
  official_quota: GatewayOfficialQuota | string | null;
  official_quota_reason?: string | null;
  used_usd?: string | null;
  reserved_usd?: string | null;
  monthly_used_usd?: string | null;
  monthly_cap_usd?: string | null;
  weekly_used_usd?: string | null;
  weekly_cap_usd?: string | null;
  next_release?: string | null;
  reset_at?: string | null;
  as_of?: string | null;
  timezone?: string | null;
  unavailable?: readonly string[];
  usage?: GatewayUsageWindowState | null;
  tokens?: GatewayUsageWindowState | null;
  concurrency?: GatewayUsageWindowState | null;
  quality?: string | null;
}

export interface GatewayCredentialSource {
  resolve(): Promise<string | undefined>;
}

export interface GatewayRequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
  stream?: boolean;
}

export interface GatewayClientOptions {
  baseUrl: string;
  credentials: GatewayCredentialSource;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Test-harness-only loopback override; production callers must leave it unset. */
  allowLoopback?: boolean;
}

export interface GatewayHttpResult<T> {
  value: T | undefined;
  requestId: string;
  etag?: string;
  revision?: string;
  notModified?: boolean;
}

export const GATEWAY_RECOVERY_ENTRY_TYPE = "gateway-recovery";
export const GATEWAY_RECOVERY_STATUS_KEY = "gateway-recovery";
export const GATEWAY_RECOVERY_MAX_RETRIES = 3;

export interface GatewayRequestStatus {
  readonly id?: string;
  readonly status: string;
  readonly retry: number;
  readonly maxRetries: number;
  readonly resumeSupported: boolean;
  readonly recoveryStage?: string | null;
}

export interface GatewayJobEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly cursor: string | null;
  readonly toolCallIds: readonly string[];
  readonly confirmed: boolean;
}

export interface GatewayJobState {
  readonly id?: string;
  readonly status: string;
  readonly retry: number;
  readonly maxRetries: number;
  readonly resumeSupported: boolean;
  readonly remoteCursor: string | null;
  readonly events: readonly GatewayJobEvent[];
}

export interface GatewayJobCancelResult {
  readonly status: string;
  readonly pending: boolean;
  readonly confirmed: boolean;
}

export type GatewayJobEventsResult =
  | { readonly kind: "stream"; readonly body: ReadableStream<Uint8Array>; readonly requestId: string; readonly status: number; readonly recoveryStage?: string }
  | { readonly kind: "terminal"; readonly requestId: string; readonly status: string; readonly resumeSupported: boolean; readonly events: readonly GatewayJobEvent[] }
  | { readonly kind: "cancel-pending"; readonly requestId: string; readonly status: string; readonly resumeSupported: boolean }
  | { readonly kind: "uncertain"; readonly requestId: string; readonly status: string; readonly resumeSupported: boolean; readonly events: readonly GatewayJobEvent[] };

export interface GatewayProfileFixture {
  readonly fixture: "synthetic-profile";
  readonly api_prefix: typeof GATEWAY_API_PREFIX;
  readonly profile: GatewayProfile;
}

export const SYNTHETIC_PROFILE: GatewayProfileFixture = Object.freeze({
  fixture: "synthetic-profile",
  api_prefix: GATEWAY_API_PREFIX,
  profile: Object.freeze({
    kind: "synthetic",
    display_name: "Synthetic PI profile",
    scope: "test-only",
    issuer: "synthetic-issuer",
    identity: "synthetic-user@example.invalid",
    organization: "synthetic-organization",
    device: "synthetic-device",
  }),
});

export const GATEWAY_API_CONTRACT_VERSION = GATEWAY_API_PREFIX.replace(/^\//, "");
export const GATEWAY_HOST_MIN_VERSION = "1.3.0";
export const GATEWAY_HOST_MAX_MAJOR = 1;
export const GATEWAY_VERIFIED_HOST_VERSIONS = Object.freeze(["1.3.0", "1.4.0", "1.5.0", "1.7.0"]);
