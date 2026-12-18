import type { GatewayProvider } from "./contract.js";
import type { GatewayIdentity } from "./identity.js";
import { maskGatewayIdentity } from "./identity.js";
import { formatGatewayDateTime, sanitizeGatewayDisplayText } from "./format.js";

export const GATEWAY_CATALOG_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export type GatewayConnectionState = "connected" | "stale" | "degraded";

export interface GatewayStatusSnapshot {
  origin: string;
  identity: GatewayIdentity;
  providers: readonly GatewayProvider[];
  providerRevision?: string;
  catalog?: { revision: string; fetchedAt: number; modelCount: number };
  now: number;
}

export interface GatewayStatusDescription {
  text: string;
  state: GatewayConnectionState;
  stale: boolean;
  catalogStale: boolean;
  providerHealth: string;
}

export function maskGatewayDevice(device: string): string {
  const cleaned = sanitizeGatewayDisplayText(device, 120);
  const characters = [...cleaned];
  if (characters.length === 0) return "***";
  if (characters.length <= 4) return `${characters[0]}***`;
  return `${characters.slice(0, 2).join("")}***${characters.slice(-2).join("")}`;
}

export function describeGatewayStatus(snapshot: GatewayStatusSnapshot): GatewayStatusDescription {
  const providerIds = snapshot.providers.map((provider) => provider.id).join(", ");
  const providerHealth = snapshot.providers
    .map((provider) => `${provider.id}=${sanitizeGatewayDisplayText(provider.health, 32)}`)
    .join(", ");
  let providerStale = false;
  let providerUnhealthy = false;
  for (const provider of snapshot.providers) {
    const health = provider.health.toLowerCase();
    if (health === "healthy") continue;
    providerUnhealthy = true;
    if (health.includes("stale") || health.includes("outdated") || health.includes("expired")) providerStale = true;
  }
  const catalogAge = snapshot.catalog ? snapshot.now - snapshot.catalog.fetchedAt : undefined;
  const catalogStale = catalogAge !== undefined && catalogAge > GATEWAY_CATALOG_STALE_AFTER_MS;
  const stale = catalogStale || providerStale;
  const state: GatewayConnectionState = stale ? "stale" : providerUnhealthy ? "degraded" : "connected";
  const revision = snapshot.catalog?.revision ?? snapshot.providerRevision ?? "unknown";
  const modelCount = snapshot.catalog?.modelCount ?? 0;
  const fetched = snapshot.catalog
    ? formatGatewayDateTime(new Date(snapshot.catalog.fetchedAt).toISOString(), null)
    : null;
  const catalogState = snapshot.catalog ? (catalogStale ? "stale" : "current") : "not loaded";
  const parts = [
    `Connected to ${snapshot.origin} as ${maskGatewayIdentity(snapshot.identity)} (${sanitizeGatewayDisplayText(snapshot.identity.organization, 120)}); providers: ${providerIds || "none"}`,
    `device: ${maskGatewayDevice(snapshot.identity.device)}`,
    `state: ${state}`,
    `revision: ${sanitizeGatewayDisplayText(revision, 120)}`,
    `models: ${modelCount}`,
    `catalog: ${catalogState} (fetched ${fetched ?? "never"})`,
    `providers health: ${providerHealth || "none"}`,
  ];
  return { text: parts.join("; "), state, stale, catalogStale, providerHealth };
}

export function describeGatewayRevokedStatus(): string {
  return "Gateway access revoked; Configure a Gateway device credential with /gateway login.";
}

export function describeGatewayOfflineError(error: { message: string; code: string }): string {
  return `Gateway offline: ${error.message} [${error.code}]`;
}
