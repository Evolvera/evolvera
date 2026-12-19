import { createHash } from "node:crypto";
import type { GatewayProfile } from "./contract.js";

export interface GatewayIdentity {
  issuer: string;
  identity: string;
  organization: string;
  device: string;
}

const identityKeys = new Set(["identity", "subject", "sub", "user_id", "user"]);
const organizationKeys = new Set(["organization", "organization_id", "org", "org_id", "tenant", "tenant_id"]);
const deviceKeys = new Set(["device", "device_id"]);
const issuerKeys = new Set(["issuer", "issuer_id"]);

function valueOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["id", "sub", "subject", "email"]) {
    if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
  }
  return undefined;
}

function findValue(profile: GatewayProfile, keys: ReadonlySet<string>): string | undefined {
  const pending: unknown[] = [profile];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const [key, child] of Object.entries(value)) {
      if (keys.has(key.toLowerCase())) {
        const match = valueOf(child);
        if (match) return match;
      }
      if (child && typeof child === "object") pending.push(child);
    }
  }
  return undefined;
}

export function readGatewayIdentity(profile: GatewayProfile): GatewayIdentity {
  const identity = {
    issuer: findValue(profile, issuerKeys),
    identity: findValue(profile, identityKeys),
    organization: findValue(profile, organizationKeys),
    device: findValue(profile, deviceKeys),
  };
  if (!identity.issuer || !identity.identity || !identity.organization || !identity.device) {
    throw new Error("Gateway profile is missing issuer, identity, organization, or device information.");
  }
  return identity as GatewayIdentity;
}

export function gatewayCredentialAccount(origin: string, identity: GatewayIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify(["pi.gateway.device.v1", origin, identity.issuer, identity.identity, identity.organization, identity.device]))
    .digest("hex");
}

export function gatewayProfileAccount(sessionId: string): string {
  return `profile:${createHash("sha256").update(sessionId).digest("hex")}`;
}

export function maskGatewayIdentity(identity: GatewayIdentity): string {
  const value = identity.identity;
  const separator = value.indexOf("@");
  if (separator > 0) return `${value[0]}***${value.slice(separator)}`;
  return `${value.slice(0, 1)}***${value.slice(-1)}`;
}
