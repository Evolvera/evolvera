import { GatewayError } from "./client.js";
import { gatewayAgentDir } from "./delegation.js";
import { GATEWAY_ALLOWED_ORIGINS_ENV, parseAllowedGatewayOrigins, parseGatewayOrigin } from "./origin.js";
import {
  gatewayCorporateMarkerPath,
  gatewayCorporateOriginHash,
  gatewayCorporateProfilePath,
  readGatewayCorporateMarkerFile,
  readGatewayCorporateProfileFile,
  removeGatewayCorporateMarkerFile,
  removeGatewayCorporateProfileFile,
  writeGatewayCorporateMarkerFile,
  writeGatewayCorporateProfileFile,
} from "./profile-format.mjs";

export type GatewayCorporateProfileState =
  | { readonly status: "absent" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "valid"; readonly origin: string };

export function gatewayCorporateProfilePathFor(agentDir?: string): string {
  return gatewayCorporateProfilePath(agentDir ?? gatewayAgentDir());
}

export function gatewayCorporateMarkerPathFor(agentDir?: string): string {
  return gatewayCorporateMarkerPath(agentDir ?? gatewayAgentDir());
}

/**
 * Unified operator-configured corporate state. A durable marker records that corporate mode was
 * configured: a missing, invalid, or tampered profile while the marker exists fails closed as invalid.
 */
export function readGatewayCorporateProfile(agentDir?: string): GatewayCorporateProfileState {
  const dir = agentDir ?? gatewayAgentDir();
  const marker = readGatewayCorporateMarkerFile(gatewayCorporateMarkerPathFor(dir)) as
    | { status: "absent" }
    | { status: "invalid"; reason: string }
    | { status: "valid"; originHash: string };
  const profile = readGatewayCorporateProfileFile(gatewayCorporateProfilePathFor(dir)) as GatewayCorporateProfileState;
  if (marker.status === "absent" && profile.status === "absent") return { status: "absent" };
  if (marker.status === "invalid") return { status: "invalid", reason: `corporate mode marker is invalid (${marker.reason})` };
  if (marker.status === "valid") {
    if (profile.status === "absent") return { status: "invalid", reason: "the corporate profile is missing while the corporate mode marker exists" };
    if (profile.status === "invalid") return { status: "invalid", reason: `the corporate profile is invalid (${profile.reason}) while the corporate mode marker exists` };
    if (gatewayCorporateOriginHash(profile.origin) !== marker.originHash) {
      return { status: "invalid", reason: "the corporate profile destination does not match the corporate mode marker" };
    }
    return profile;
  }
  return profile;
}

/** True whenever the operator configured a corporate profile, including a missing, invalid, or tampered one (fail closed). */
export function gatewayCorporateProfileActive(agentDir?: string): boolean {
  return readGatewayCorporateProfile(agentDir).status !== "absent";
}

export function gatewayCorporateProfileRepairGuidance(): string {
  return "Repair the corporate Gateway profile with install.sh --gateway-profile <https origin> (or install.ps1 -GatewayProfile <https origin>) using a trusted HTTPS destination, then restart PI or run /reload; an operator can also clear it with install.sh --clear-gateway-profile (or install.ps1 -ClearGatewayProfile) on an interactive terminal. Until repaired, corporate restrictions stay active and direct providers stay unused.";
}

export interface GatewayCorporateOriginOptions {
  allowLoopback?: boolean;
  allowedOrigins?: string;
  agentDir?: string;
}

export function assertAllowedGatewayDestination(origin: string, options: GatewayCorporateOriginOptions = {}): string {
  const rawAllowed = options.allowedOrigins ?? process.env[GATEWAY_ALLOWED_ORIGINS_ENV];
  let allowed: Set<string> | undefined;
  try {
    allowed = parseAllowedGatewayOrigins(rawAllowed, { allowLoopback: options.allowLoopback });
  } catch (cause) {
    throw new GatewayError(`Invalid Gateway allowed-origin configuration. [${GATEWAY_ALLOWED_ORIGINS_ENV}]`, { code: "configuration", cause });
  }
  if (allowed && !allowed.has(origin)) {
    throw new GatewayError(`Gateway origin ${origin} is not listed in ${GATEWAY_ALLOWED_ORIGINS_ENV}.`, { code: "configuration" });
  }
  return origin;
}

/** Resolves the trusted operator-configured corporate destination, failing closed on any invalid state. */
export function resolveGatewayCorporateOrigin(options: GatewayCorporateOriginOptions = {}): string | undefined {
  const state = readGatewayCorporateProfile(options.agentDir);
  if (state.status === "absent") return undefined;
  if (state.status === "invalid") {
    throw new GatewayError(`The corporate Gateway profile is invalid: ${state.reason}. ${gatewayCorporateProfileRepairGuidance()}`, { code: "configuration" });
  }
  let origin: string;
  try {
    origin = parseGatewayOrigin(state.origin, { allowLoopback: options.allowLoopback }).origin;
  } catch (cause) {
    throw new GatewayError(`The corporate Gateway profile destination is not a trusted HTTPS origin. ${gatewayCorporateProfileRepairGuidance()}`, { code: "configuration", cause });
  }
  return assertAllowedGatewayDestination(origin, options);
}

export interface GatewayCorporateProfileWriteOptions extends GatewayCorporateOriginOptions {}

/** Validates the destination before writing the corporate profile and its durable marker; nothing is published on failure. */
export function writeGatewayCorporateProfile(origin: string, options: GatewayCorporateProfileWriteOptions = {}): string {
  let normalized: string;
  try {
    normalized = parseGatewayOrigin(origin, { allowLoopback: options.allowLoopback }).origin;
  } catch (cause) {
    const detail = cause instanceof Error && cause.message ? cause.message : "Invalid Gateway destination.";
    throw new GatewayError(`${detail} ${gatewayCorporateProfileRepairGuidance()}`, { code: "configuration", cause });
  }
  assertAllowedGatewayDestination(normalized, options);
  const profileFile = gatewayCorporateProfilePathFor(options.agentDir);
  const markerFile = gatewayCorporateMarkerPathFor(options.agentDir);
  writeGatewayCorporateProfileFile(profileFile, normalized);
  try {
    writeGatewayCorporateMarkerFile(markerFile, gatewayCorporateOriginHash(normalized));
  } catch (error) {
    try {
      removeGatewayCorporateProfileFile(profileFile);
    } catch {
      // The marker failed; the profile alone still keeps corporate restrictions active.
    }
    throw error;
  }
  return normalized;
}

export function removeGatewayCorporateProfile(agentDir?: string): boolean {
  const profileRemoved = removeGatewayCorporateProfileFile(gatewayCorporateProfilePathFor(agentDir));
  const markerRemoved = removeGatewayCorporateMarkerFile(gatewayCorporateMarkerPathFor(agentDir));
  return profileRemoved || markerRemoved;
}
