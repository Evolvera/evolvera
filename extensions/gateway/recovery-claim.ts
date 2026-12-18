import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GatewayRecoveryClaimOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
}

export interface GatewayRecoveryClaimRecord {
  readonly version: 1;
  readonly key: string;
  readonly stepId: string;
  readonly logicalId?: string;
  readonly idempotencyKey: string;
  readonly sessionId: string;
  readonly owner: GatewayRecoveryClaimOwner;
  readonly state: "claimed" | "settled";
  readonly createdAt: number;
  readonly settledAt?: number;
  readonly outcome?: string;
}

export interface GatewayRecoveryClaimHandle {
  readonly path: string;
  readonly key: string;
  readonly token: string;
}

export type GatewayRecoveryClaimAcquisition =
  | { readonly acquired: true; readonly handle: GatewayRecoveryClaimHandle }
  | { readonly acquired: false; readonly reason: "held" | "unavailable"; readonly owner?: GatewayRecoveryClaimOwner };

const CLAIM_MAX_FILE_BYTES = 64 * 1024;

export function gatewayRecoveryClaimKey(input: {
  origin: string;
  account: string;
  sessionId: string;
  stepId: string;
  logicalId?: string;
  idempotencyKey: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([
      "pi.gateway.recovery.claim.v2",
      input.origin,
      input.account,
      input.sessionId,
      input.stepId,
      input.logicalId ?? "",
      input.idempotencyKey,
    ]))
    .digest("hex");
}

function claimPath(directory: string, key: string): string {
  return path.join(directory, `${key}.claim`);
}

function isSafeKey(key: string): boolean {
  return /^[a-f0-9]{32,128}$/.test(key);
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function parseClaim(value: unknown): GatewayRecoveryClaimRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const owner = record.owner;
  if (record.version !== 1
    || !bounded(record.key, 128) || !isSafeKey(record.key)
    || !bounded(record.stepId, 128)
    || !bounded(record.idempotencyKey, 200)
    || !bounded(record.sessionId, 200)
    || !(record.logicalId === undefined || bounded(record.logicalId, 200))
    || !owner || typeof owner !== "object" || Array.isArray(owner)
    || !Number.isSafeInteger((owner as Record<string, unknown>).pid)
    || !bounded((owner as Record<string, unknown>).host, 256)
    || !bounded((owner as Record<string, unknown>).token, 128)
    || !(record.state === "claimed" || record.state === "settled")
    || typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)
    || !(record.settledAt === undefined || (typeof record.settledAt === "number" && Number.isFinite(record.settledAt)))
    || !(record.outcome === undefined || bounded(record.outcome, 64))) {
    return undefined;
  }
  return record as unknown as GatewayRecoveryClaimRecord;
}

export function readRecoveryClaim(directory: string, key: string): GatewayRecoveryClaimRecord | undefined {
  if (!isSafeKey(key)) return undefined;
  try {
    const file = claimPath(directory, key);
    if (fs.statSync(file).size > CLAIM_MAX_FILE_BYTES) return undefined;
    return parseClaim(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

function processState(pid: number): "alive" | "dead" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  if (pid === process.pid) return "alive";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

function ownerProvablyDead(record: GatewayRecoveryClaimRecord): boolean {
  if (record.owner.host !== os.hostname()) return false;
  if (!bounded(record.owner.token, 128)) return false;
  return processState(record.owner.pid) === "dead";
}

type ExclusiveCreate = "created" | "exists" | "failed";

function createExclusive(target: string, record: GatewayRecoveryClaimRecord): ExclusiveCreate {
  const payload = JSON.stringify(record);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, payload, { mode: 0o600 });
    try {
      fs.linkSync(temp, target);
      return "created";
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EEXIST") return "exists";
      if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM" || code === "EXDEV") {
        try {
          const fd = fs.openSync(target, "wx", 0o600);
          try {
            fs.writeFileSync(fd, payload);
          } finally {
            fs.closeSync(fd);
          }
          return "created";
        } catch (openError) {
          return (openError as { code?: string }).code === "EEXIST" ? "exists" : "failed";
        }
      }
      return "failed";
    }
  } catch {
    return "failed";
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // The temporary file is already removed.
    }
  }
}

export function acquireRecoveryClaim(input: {
  directory: string;
  key: string;
  stepId: string;
  logicalId?: string;
  idempotencyKey: string;
  sessionId: string;
  now?: number;
}): GatewayRecoveryClaimAcquisition {
  if (!isSafeKey(input.key)) return { acquired: false, reason: "unavailable" };
  try {
    fs.mkdirSync(input.directory, { recursive: true, mode: 0o700 });
  } catch {
    return { acquired: false, reason: "unavailable" };
  }
  const token = randomUUID();
  const record: GatewayRecoveryClaimRecord = {
    version: 1,
    key: input.key,
    stepId: input.stepId,
    ...(input.logicalId ? { logicalId: input.logicalId } : {}),
    idempotencyKey: input.idempotencyKey,
    sessionId: input.sessionId,
    owner: { pid: process.pid, host: os.hostname(), token },
    state: "claimed",
    createdAt: input.now ?? Date.now(),
  };
  const target = claimPath(input.directory, input.key);
  const attempt = createExclusive(target, record);
  if (attempt === "created") return { acquired: true, handle: { path: target, key: input.key, token } };
  if (attempt === "failed") return { acquired: false, reason: "unavailable" };
  const existing = readRecoveryClaim(input.directory, input.key);
  if (!existing) return { acquired: false, reason: "held" };
  if (existing.state === "settled") return { acquired: false, reason: "held", owner: existing.owner };
  if (!ownerProvablyDead(existing)) return { acquired: false, reason: "held", owner: existing.owner };
  const tombstone = `${target}.tomb-${createHash("sha256").update(existing.owner.token).digest("hex").slice(0, 24)}`;
  let election: number;
  try {
    election = fs.openSync(tombstone, "wx", 0o600);
  } catch {
    return { acquired: false, reason: "held", owner: existing.owner };
  }
  try {
    fs.writeFileSync(election, JSON.stringify({ version: 1, key: input.key, owner: existing.owner, takenAt: Date.now() }), { mode: 0o600 });
  } finally {
    try {
      fs.closeSync(election);
    } catch {
      // The election marker is closed.
    }
  }
  const current = readRecoveryClaim(input.directory, input.key);
  if (!current || current.state !== "claimed" || current.owner.token !== existing.owner.token) {
    return { acquired: false, reason: "held", owner: existing.owner };
  }
  try {
    fs.unlinkSync(target);
  } catch {
    return { acquired: false, reason: "held", owner: existing.owner };
  }
  const takeover = createExclusive(target, record);
  if (takeover !== "created") return { acquired: false, reason: takeover === "exists" ? "held" : "unavailable" };
  return { acquired: true, handle: { path: target, key: input.key, token } };
}

export function settleRecoveryClaim(handle: GatewayRecoveryClaimHandle, outcome: string, now = Date.now()): void {
  try {
    const current = readRecoveryClaim(path.dirname(handle.path), handle.key);
    if (!current || current.owner.token !== handle.token) return;
    const settled: GatewayRecoveryClaimRecord = {
      ...current,
      state: "settled",
      settledAt: now,
      outcome: bounded(outcome, 64) ? outcome : "unknown",
    };
    const temp = `${handle.path}.${handle.token}.settled`;
    fs.writeFileSync(temp, JSON.stringify(settled), { mode: 0o600 });
    fs.renameSync(temp, handle.path);
  } catch {
    // Only the claim owner can settle it; a failed settle leaves the claim held.
  }
}

export function releaseRecoveryClaim(handle: GatewayRecoveryClaimHandle): void {
  try {
    const current = readRecoveryClaim(path.dirname(handle.path), handle.key);
    if (!current || current.owner.token !== handle.token) return;
    fs.unlinkSync(handle.path);
  } catch {
    // The claim is already gone.
  }
}
