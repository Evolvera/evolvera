import { GatewayError } from "./client.js";
import { gatewayAgentDir } from "./delegation.js";
import { GATEWAY_ALLOWED_ORIGINS_ENV, parseAllowedGatewayOrigins, parseGatewayOrigin } from "./origin.js";
import {
  gatewayCorporateProfilePath,
  readGatewayCorporateProfileFile,
  removeGatewayCorporateProfileFile,
  writeGatewayCorporateProfileFile,
} from "./profile-format.mjs";

export type GatewayCorporateProfileState =
  | { readonly status: "absent" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "valid"; readonly origin: string };

export function gatewayCorporateProfilePathFor(agentDir?: string): string {
  return gatewayCorporateProfilePath(agentDir ?? gatewayAgentDir());
}

export function readGatewayCorporateProfile(agentDir?: string): GatewayCorporateProfileState {
  return readGatewayCorporateProfileFile(gatewayCorporateProfilePathFor(agentDir)) as GatewayCorporateProfileState;
}

/** True whenever the operator configured a corporate profile, including an invalid or unreadable one (fail closed). */
export function gatewayCorporateProfileActive(agentDir?: string): boolean {
  return readGatewayCorporateProfile(agentDir).status !== "absent";
}

export function gatewayCorporateProfileRepairGuidance(): string {
  return "Repair the corporate Gateway profile with install.sh --gateway-profile <https origin> (or install.ps1 -GatewayProfile <https origin>) using a trusted HTTPS destination, then restart PI or run /reload.";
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

/** Resolves the trusted operator-configured corporate destination, failing closed on any invalid profile. */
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

/** Validates the destination before writing the corporate profile; nothing is published on failure. */
export function writeGatewayCorporateProfile(origin: string, options: GatewayCorporateProfileWriteOptions = {}): string {
  let normalized: string;
  try {
    normalized = parseGatewayOrigin(origin, { allowLoopback: options.allowLoopback }).origin;
  } catch (cause) {
    const detail = cause instanceof Error && cause.message ? cause.message : "Invalid Gateway destination.";
    throw new GatewayError(`${detail} ${gatewayCorporateProfileRepairGuidance()}`, { code: "configuration", cause });
  }
  assertAllowedGatewayDestination(normalized, options);
  writeGatewayCorporateProfileFile(gatewayCorporateProfilePathFor(options.agentDir), normalized);
  return normalized;
}

export function removeGatewayCorporateProfile(agentDir?: string): boolean {
  return removeGatewayCorporateProfileFile(gatewayCorporateProfilePathFor(agentDir));
}
