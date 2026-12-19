import { isIP } from "node:net";

export const GATEWAY_ORIGIN_ERROR = "Gateway URL must be an HTTPS origin without path, query, or credentials.";
export const GATEWAY_DESTINATION_ERROR = "Gateway destination must be a hostname; IP literals and localhost are not allowed.";
export const GATEWAY_ALLOWED_ORIGINS_ENV = "PI_GATEWAY_ALLOWED_ORIGINS";

export interface GatewayOriginOptions {
  /** Test-harness-only loopback override; production callers must leave it unset. */
  allowLoopback?: boolean;
}

function normalizedHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1";
}

export function parseGatewayOrigin(value: string, options: GatewayOriginOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new Error(GATEWAY_ORIGIN_ERROR, { cause });
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(GATEWAY_ORIGIN_ERROR);
  }
  const hostname = normalizedHostname(url);
  if (!hostname) throw new Error(GATEWAY_ORIGIN_ERROR);
  if (isLoopbackHostname(hostname)) {
    if (!options.allowLoopback) throw new Error(GATEWAY_DESTINATION_ERROR);
  } else if (isIP(hostname)) {
    throw new Error(GATEWAY_DESTINATION_ERROR);
  }
  return url;
}

export function parseAllowedGatewayOrigins(value: string | undefined, options: GatewayOriginOptions = {}): Set<string> | undefined {
  if (value === undefined) return undefined;
  const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`${GATEWAY_ALLOWED_ORIGINS_ENV} must list at least one HTTPS origin.`);
  }
  const allowed = new Set<string>();
  for (const entry of entries) {
    try {
      allowed.add(parseGatewayOrigin(entry, options).origin);
    } catch (cause) {
      throw new Error(`${GATEWAY_ALLOWED_ORIGINS_ENV} contains an invalid origin.`, { cause });
    }
  }
  return allowed;
}

export function gatewayDestinationLabel(origin: string): string {
  const url = new URL(origin);
  return `${url.hostname}:${url.port || "443"}`;
}
