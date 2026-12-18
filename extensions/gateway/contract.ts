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

export interface GatewayUsage {
  available_usd: string;
  binding_rule: string;
  pending_usd: string;
  official_quota: string;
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
