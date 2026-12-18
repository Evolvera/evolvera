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
  readonly expiresAt: number;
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

export const GATEWAY_RECOVERY_CLAIM_TTL_MS = 10 * 60 * 1000;
const TAKEOVER_STALE_MS = 5_000;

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
      "pi.gateway.recovery.claim.v1",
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

const CLAIM_MAX_FILE_BYTES = 64 * 1024;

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
    || typeof (owner as Record<string, unknown>).pid !== "number"
    || !Number.isSafeInteger((owner as Record<string, unknown>).pid)
    || !bounded((owner as Record<string, unknown>).host, 256)
    || !bounded((owner as Record<string, unknown>).token, 128)
    || !(record.state === "claimed" || record.state === "settled")
    || typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)
    || typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)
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

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

export function recoveryClaimStale(record: GatewayRecoveryClaimRecord, now: number): boolean {
  if (record.state === "settled") return false;
  if (now >= record.expiresAt) return true;
  if (record.owner.host !== os.hostname()) return false;
  if (record.owner.pid === process.pid) return false;
  return !processAlive(record.owner.pid);
}

export function acquireRecoveryClaim(input: {
  directory: string;
  key: string;
  stepId: string;
  logicalId?: string;
  idempotencyKey: string;
  sessionId: string;
  ttlMs?: number;
  now?: number;
}): GatewayRecoveryClaimAcquisition {
  if (!isSafeKey(input.key)) return { acquired: false, reason: "unavailable" };
  const now = input.now ?? Date.now();
  const ttlMs = Number.isSafeInteger(input.ttlMs) && (input.ttlMs ?? 0) > 0
    ? Math.min(input.ttlMs!, 24 * 60 * 60 * 1000)
    : GATEWAY_RECOVERY_CLAIM_TTL_MS;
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
    createdAt: now,
    expiresAt: now + ttlMs,
  };
  try {
    fs.mkdirSync(input.directory, { recursive: true, mode: 0o700 });
  } catch {
    return { acquired: false, reason: "unavailable" };
  }
  const target = claimPath(input.directory, input.key);
  const temp = path.join(input.directory, `.${input.key}.${process.pid}.${token}.tmp`);
  const cleanup = () => { try { fs.unlinkSync(temp); } catch { /* removed */ } };
  try {
    fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    try {
      fs.linkSync(temp, target);
      return { acquired: true, handle: { path: target, key: input.key, token } };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EEXIST") {
        // fall through to inspect the existing claim
      } else if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM" || code === "EXDEV") {
        try {
          const fd = fs.openSync(target, "wx", 0o600);
          try { fs.writeFileSync(fd, JSON.stringify(record)); } finally { fs.closeSync(fd); }
          return { acquired: true, handle: { path: target, key: input.key, token } };
        } catch (openError) {
          if ((openError as { code?: string }).code !== "EEXIST") return { acquired: false, reason: "unavailable" };
        }
      } else {
        return { acquired: false, reason: "unavailable" };
      }
    }
  } catch {
    return { acquired: false, reason: "unavailable" };
  } finally {
    cleanup();
  }
  const existing = readRecoveryClaim(input.directory, input.key);
  if (!existing) {
    try {
      const fd = fs.openSync(target, "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(record)); } finally { fs.closeSync(fd); }
      return { acquired: true, handle: { path: target, key: input.key, token } };
    } catch {
      return { acquired: false, reason: "held" };
    }
  }
  if (!recoveryClaimStale(existing, now)) {
    return { acquired: false, reason: "held", owner: existing.owner };
  }
  const takeover = `${target}.takeover`;
  let lockFd: number;
  try {
    try {
      const stats = fs.statSync(takeover);
      if (now - stats.mtimeMs > TAKEOVER_STALE_MS) fs.unlinkSync(takeover);
    } catch {
      // no stale takeover lock to clear
    }
    lockFd = fs.openSync(takeover, "wx", 0o600);
  } catch {
    const current = readRecoveryClaim(input.directory, input.key);
    if (current && !recoveryClaimStale(current, now)) return { acquired: false, reason: "held", owner: current.owner };
    return { acquired: false, reason: "held", owner: existing.owner };
  }
  try {
    fs.closeSync(lockFd);
    const again = readRecoveryClaim(input.directory, input.key);
    if (again && !recoveryClaimStale(again, now)) return { acquired: false, reason: "held", owner: again.owner };
    const replacement = path.join(input.directory, `.${input.key}.${token}.takeover.tmp`);
    try {
      fs.writeFileSync(replacement, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(replacement, target);
      return { acquired: true, handle: { path: target, key: input.key, token } };
    } catch {
      try { fs.unlinkSync(replacement); } catch { /* removed */ }
      return { acquired: false, reason: "unavailable" };
    }
  } finally {
    try { fs.unlinkSync(takeover); } catch { /* removed */ }
  }
}

export function settleRecoveryClaim(handle: GatewayRecoveryClaimHandle, outcome: string, now = Date.now()): void {
  try {
    const current = readRecoveryClaim(path.dirname(handle.path), handle.key);
    if (!current || current.owner.token !== handle.token) return;
    const settled: GatewayRecoveryClaimRecord = {
      ...current,
      state: "settled",
      settledAt: now,
      outcome,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const temp = `${handle.path}.${handle.token}.settled`;
    fs.writeFileSync(temp, JSON.stringify(settled), { mode: 0o600 });
    fs.renameSync(temp, handle.path);
  } catch {
    // The claim remains until it expires or its owner is gone.
  }
}

export function releaseRecoveryClaim(handle: GatewayRecoveryClaimHandle): void {
  try {
    const current = readRecoveryClaim(path.dirname(handle.path), handle.key);
    if (current && current.owner.token !== handle.token) return;
    fs.unlinkSync(handle.path);
  } catch {
    // The claim is already gone.
  }
}
