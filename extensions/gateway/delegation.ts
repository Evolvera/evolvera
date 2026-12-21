import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";

export const GATEWAY_DELEGATION_ENV = "PI_GATEWAY_DELEGATION";
export const GATEWAY_DELEGATION_MAX_DEPTH = 4;
export const GATEWAY_DELEGATION_TTL_MS = 5_000;
export const GATEWAY_DELEGATION_HEARTBEAT_MS = 1_500;
export const GATEWAY_DELEGATION_RENEW_SLACK_MS = 100;

function delegationRenewSlackMs(): number {
  return Math.min(GATEWAY_DELEGATION_RENEW_SLACK_MS, Math.max(1, Math.floor(gatewayDelegationTtlMs() / 4)));
}
const MAX_SMALL_FILE_BYTES = 16 * 1024;
const MAX_DELEGATION_GRANTS = 512;
const MAX_DIRECTORY_ENTRIES = 4096;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const GRANT_VERSION = 1;
const POLICY_VERSION = 1;
const GENERATION_PATTERN = /^[a-f0-9]{64}$/;

export interface GatewayProfileReference {
  readonly origin: string;
  readonly account: string;
}

export interface GatewayDelegationGrant {
  readonly version: 1;
  readonly tokenHash: string;
  readonly reference: GatewayProfileReference;
  readonly parentSessionId: string;
  readonly parentGeneration: string;
  readonly parentPid: number;
  readonly parentHost: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export type GatewayDelegationInvalidReason = "revoked" | "expired" | "parent-gone" | "parent-unverifiable";

export interface GatewaySessionHeader {
  readonly id: string;
  readonly parentSession?: string;
}

export interface GatewayDelegationAncestor {
  readonly sessionId: string;
  readonly depth: number;
}

export function isValidGatewaySessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && SESSION_ID_PATTERN.test(value);
}

export function isValidDelegationToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

function positiveEnvMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function gatewayDelegationTtlMs(): number {
  return positiveEnvMs("PI_GATEWAY_DELEGATION_TTL_MS", GATEWAY_DELEGATION_TTL_MS);
}

export function gatewayDelegationHeartbeatMs(): number {
  return positiveEnvMs("PI_GATEWAY_DELEGATION_HEARTBEAT_MS", GATEWAY_DELEGATION_HEARTBEAT_MS);
}

export function hashDelegationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Generation of the parent profile: a digest of the stored vault reference, so any rewrite changes it. */
export function gatewayProfileReferenceGeneration(rawReference: string): string {
  return createHash("sha256").update(rawReference).digest("hex");
}

function expandHome(value: string): string {
  const home = homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

export function gatewayAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  return configured ? expandHome(configured) : join(homedir(), ".pi", "agent");
}

export function gatewaySessionsRoots(agentDir: string = gatewayAgentDir()): readonly string[] {
  const roots = [join(agentDir, "sessions")];
  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (sessionDir) roots.push(expandHome(sessionDir));
  return roots;
}

export function gatewayDelegationsDir(agentDir: string = gatewayAgentDir()): string {
  return join(agentDir, "gateway", "delegations");
}

export function gatewayPolicyDir(agentDir: string = gatewayAgentDir()): string {
  return join(agentDir, "gateway", "policy");
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  chmodSync(join(dir, ".."), 0o700);
}

function writePrivateFileAtomic(file: string, content: string): void {
  const dir = join(file, "..");
  ensurePrivateDir(dir);
  const temporary = join(dir, `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
    chmodSync(file, 0o600);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readBoundedPrivateFile(file: string, dir: string): string | undefined {
  let directoryReal: string;
  try {
    directoryReal = realpathSync(dir);
  } catch {
    return undefined;
  }
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  let handle: number | undefined;
  try {
    handle = openSync(file, "r");
    const opened = fstatSync(handle);
    if (!opened.isFile() || opened.size <= 0 || opened.size > MAX_SMALL_FILE_BYTES) return undefined;
    const buffer = Buffer.alloc(opened.size);
    const read = readSync(handle, buffer, 0, opened.size, 0);
    if (read !== opened.size) return undefined;
    const real = realpathSync(file);
    if (!real.startsWith(directoryReal.endsWith(sep) ? directoryReal : `${directoryReal}${sep}`)) return undefined;
    return buffer.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        closeSync(handle);
      } catch {
        // Closing a probe handle cannot fail a delegation decision.
      }
    }
  }
}

function validReference(value: unknown): GatewayProfileReference | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { origin?: unknown; account?: unknown };
  if (typeof record.origin !== "string" || typeof record.account !== "string") return undefined;
  if (!/^[a-f0-9]{64}$/.test(record.account)) return undefined;
  try {
    new URL(record.origin);
  } catch {
    return undefined;
  }
  return { origin: record.origin, account: record.account };
}

function parseGrant(raw: string | undefined): GatewayDelegationGrant | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.version !== GRANT_VERSION) return undefined;
  if (!isValidDelegationToken(record.tokenHash)) return undefined;
  const reference = validReference(record.reference);
  if (!reference) return undefined;
  if (!isValidGatewaySessionId(record.parentSessionId)) return undefined;
  if (typeof record.parentGeneration !== "string" || !GENERATION_PATTERN.test(record.parentGeneration)) return undefined;
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) return undefined;
  if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) return undefined;
  if (typeof record.parentPid !== "number" || !Number.isSafeInteger(record.parentPid) || record.parentPid <= 0) return undefined;
  if (typeof record.parentHost !== "string" || !record.parentHost || record.parentHost.length > 255) return undefined;
  if (record.revokedAt !== null && (typeof record.revokedAt !== "number" || !Number.isFinite(record.revokedAt))) return undefined;
  return {
    version: GRANT_VERSION,
    tokenHash: record.tokenHash,
    reference,
    parentSessionId: record.parentSessionId,
    parentGeneration: record.parentGeneration,
    parentPid: record.parentPid,
    parentHost: record.parentHost,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
  };
}

const DEAD_PARENT_ERRORS = new Set(["ESRCH"]);

function parentProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !DEAD_PARENT_ERRORS.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
  }
}

/** Validity of a grant at the moment of use: revoked, expired, or a dead/unverifiable parent fails closed. */
export function validateDelegationGrant(grant: GatewayDelegationGrant | undefined, now: number = Date.now()): GatewayDelegationInvalidReason | undefined {
  if (!grant) return "revoked";
  if (grant.revokedAt !== null) return "revoked";
  if (now >= grant.expiresAt) return "expired";
  if (grant.parentHost !== hostname()) return "parent-unverifiable";
  if (!parentProcessAlive(grant.parentPid)) return "parent-gone";
  return undefined;
}

function grantPath(tokenHash: string, agentDir: string): string {
  return join(gatewayDelegationsDir(agentDir), `${tokenHash}.json`);
}

function pruneDelegationGrants(agentDir: string): void {
  const dir = gatewayDelegationsDir(agentDir);
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  if (entries.length <= MAX_DELEGATION_GRANTS) return;
  const dated: { file: string; createdAt: number }[] = [];
  for (const name of entries.slice(0, MAX_DIRECTORY_ENTRIES)) {
    const grant = parseGrant(readBoundedPrivateFile(join(dir, name), dir));
    if (grant) dated.push({ file: join(dir, name), createdAt: grant.createdAt });
  }
  dated.sort((left, right) => left.createdAt - right.createdAt);
  const excess = dated.length - MAX_DELEGATION_GRANTS;
  for (let index = 0; index < excess; index += 1) {
    try {
      rmSync(dated[index].file, { force: true });
    } catch {
      // Pruning is best effort and never blocks issuance.
    }
  }
}

export interface GatewayDelegationIssueInput {
  readonly parentSessionId: string;
  readonly reference: GatewayProfileReference;
  readonly parentGeneration: string;
  readonly parentPid?: number;
  readonly parentHost?: string;
  readonly agentDir?: string;
  readonly now?: number;
}

export function issueDelegationGrant(input: GatewayDelegationIssueInput): { token: string; grantId: string; grant: GatewayDelegationGrant } {
  if (!isValidGatewaySessionId(input.parentSessionId)) throw new Error("Gateway delegation requires a valid parent session identity.");
  if (!validReference(input.reference)) throw new Error("Gateway delegation requires a valid holder vault reference.");
  if (!GENERATION_PATTERN.test(input.parentGeneration)) throw new Error("Gateway delegation requires a parent generation digest.");
  const agentDir = input.agentDir ?? gatewayAgentDir();
  const now = input.now ?? Date.now();
  const parentPid = input.parentPid ?? process.pid;
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) throw new Error("Gateway delegation requires a valid parent process identity.");
  const parentHost = input.parentHost ?? hostname();
  if (!parentHost) throw new Error("Gateway delegation requires a parent host identity.");
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashDelegationToken(token);
  const grant: GatewayDelegationGrant = {
    version: GRANT_VERSION,
    tokenHash,
    reference: { origin: input.reference.origin, account: input.reference.account },
    parentSessionId: input.parentSessionId,
    parentGeneration: input.parentGeneration,
    parentPid,
    parentHost,
    createdAt: now,
    expiresAt: now + gatewayDelegationTtlMs(),
    revokedAt: null,
  };
  writePrivateFileAtomic(grantPath(tokenHash, agentDir), `${JSON.stringify(grant)}\n`);
  pruneDelegationGrants(agentDir);
  return { token, grantId: tokenHash, grant };
}

export function readDelegationGrant(token: unknown, agentDir: string = gatewayAgentDir()): GatewayDelegationGrant | undefined {
  if (!isValidDelegationToken(token)) return undefined;
  const tokenHash = hashDelegationToken(token);
  const dir = gatewayDelegationsDir(agentDir);
  const grant = parseGrant(readBoundedPrivateFile(grantPath(tokenHash, agentDir), dir));
  if (!grant || grant.tokenHash !== tokenHash) return undefined;
  return grant;
}

export function revokeDelegationGrantsForParent(parentSessionId: string, agentDir: string = gatewayAgentDir(), now: number = Date.now()): number {
  if (!isValidGatewaySessionId(parentSessionId)) return 0;
  const dir = gatewayDelegationsDir(agentDir);
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".json")).slice(0, MAX_DIRECTORY_ENTRIES);
  } catch {
    return 0;
  }
  let revoked = 0;
  for (const name of entries) {
    const file = join(dir, name);
    const grant = parseGrant(readBoundedPrivateFile(file, dir));
    if (!grant || grant.parentSessionId !== parentSessionId || grant.revokedAt !== null) continue;
    try {
      writePrivateFileAtomic(file, `${JSON.stringify({ ...grant, revokedAt: now })}\n`);
      revoked += 1;
    } catch {
      // A grant that cannot be rewritten stays unusable for the child when the parent reference changes.
    }
  }
  return revoked;
}

/**
 * Extends the short lifetime of grants that are still valid; an expired grant is never resurrected
 * by the heartbeat, only a new explicit issuance from the live parent produces a usable grant.
 */
export function renewDelegationGrantsForParent(parentSessionId: string, agentDir: string = gatewayAgentDir(), now: number = Date.now()): number {
  if (!isValidGatewaySessionId(parentSessionId)) return 0;
  const dir = gatewayDelegationsDir(agentDir);
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".json")).slice(0, MAX_DIRECTORY_ENTRIES);
  } catch {
    return 0;
  }
  let renewed = 0;
  for (const name of entries) {
    const file = join(dir, name);
    const grant = parseGrant(readBoundedPrivateFile(file, dir));
    if (!grant || grant.parentSessionId !== parentSessionId || grant.revokedAt !== null) continue;
    if (grant.expiresAt <= now + delegationRenewSlackMs()) continue;
    try {
      writePrivateFileAtomic(file, `${JSON.stringify({ ...grant, expiresAt: now + gatewayDelegationTtlMs() })}\n`);
      renewed += 1;
    } catch {
      // A grant that cannot be renewed expires on its own.
    }
  }
  return renewed;
}

function policyPath(sessionId: string, agentDir: string): string {
  return join(gatewayPolicyDir(agentDir), `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

export function writeGatewaySessionPolicy(sessionId: unknown, agentDir: string = gatewayAgentDir()): boolean {
  if (!isValidGatewaySessionId(sessionId)) return false;
  try {
    const record = { version: POLICY_VERSION, mode: "gateway", updatedAt: Date.now() };
    writePrivateFileAtomic(policyPath(sessionId, agentDir), `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

export function readGatewaySessionPolicy(sessionId: unknown, agentDir: string = gatewayAgentDir()): boolean {
  if (!isValidGatewaySessionId(sessionId)) return false;
  const dir = gatewayPolicyDir(agentDir);
  const raw = readBoundedPrivateFile(policyPath(sessionId, agentDir), dir);
  if (!raw) return false;
  try {
    const record = JSON.parse(raw) as { version?: unknown; mode?: unknown };
    return record.version === POLICY_VERSION && record.mode === "gateway";
  } catch {
    return false;
  }
}

export function clearGatewaySessionPolicy(sessionId: unknown, agentDir: string = gatewayAgentDir()): void {
  if (!isValidGatewaySessionId(sessionId)) return;
  try {
    rmSync(policyPath(sessionId, agentDir), { force: true });
  } catch {
    // Removing an already missing policy is a no-op.
  }
}

function readBoundedFirstLine(file: string): string | undefined {
  let handle: number | undefined;
  try {
    handle = openSync(file, "r");
    const stat = fstatSync(handle);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    const length = Math.min(stat.size, MAX_SMALL_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(handle, buffer, 0, length, 0);
    if (read <= 0) return undefined;
    const newline = buffer.subarray(0, read).indexOf(0x0a);
    return buffer.subarray(0, newline === -1 ? read : newline).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        closeSync(handle);
      } catch {
        // Closing a probe handle cannot fail a header read.
      }
    }
  }
}

function realPath(value: string): string | undefined {
  try {
    return realpathSync(resolve(value));
  } catch {
    return undefined;
  }
}

export function readGatewaySessionHeader(sessionFile: unknown, sessionsRoots: readonly string[]): GatewaySessionHeader | undefined {
  if (typeof sessionFile !== "string" || !sessionFile || !isAbsolute(sessionFile)) return undefined;
  if (!sessionFile.endsWith(".jsonl")) return undefined;
  const real = realPath(sessionFile);
  if (!real) return undefined;
  let insideRoot = false;
  for (const root of sessionsRoots) {
    const rootReal = realPath(root);
    if (!rootReal) continue;
    const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
    if (real.startsWith(prefix)) {
      insideRoot = true;
      break;
    }
  }
  if (!insideRoot) return undefined;
  const line = readBoundedFirstLine(real);
  if (line === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as { type?: unknown; id?: unknown; parentSession?: unknown };
  if (record.type !== "session" || !isValidGatewaySessionId(record.id)) return undefined;
  if (!basename(real).endsWith(`_${record.id}.jsonl`)) return undefined;
  const parentSession = typeof record.parentSession === "string" && record.parentSession.startsWith("/")
    ? record.parentSession
    : undefined;
  return { id: record.id, ...(parentSession ? { parentSession } : {}) };
}

export function gatewayAncestorSessions(parentSession: unknown, sessionsRoots: readonly string[] = gatewaySessionsRoots()): readonly GatewayDelegationAncestor[] {
  const ancestors: GatewayDelegationAncestor[] = [];
  const visited = new Set<string>();
  let next: unknown = parentSession;
  for (let depth = 1; depth <= GATEWAY_DELEGATION_MAX_DEPTH; depth += 1) {
    const header = readGatewaySessionHeader(next, sessionsRoots);
    if (!header || visited.has(header.id)) break;
    visited.add(header.id);
    ancestors.push({ sessionId: header.id, depth });
    next = header.parentSession;
  }
  return ancestors;
}

/** Gateway policy applies to the session itself or to a validated ancestor session. Policy inheritance only restricts. */
export function gatewayPolicyActive(sessionId: unknown, parentSessionFile?: unknown, agentDir: string = gatewayAgentDir()): boolean {
  if (readGatewaySessionPolicy(sessionId, agentDir)) return true;
  if (typeof parentSessionFile !== "string" || !parentSessionFile) return false;
  for (const ancestor of gatewayAncestorSessions(parentSessionFile, gatewaySessionsRoots(agentDir))) {
    if (readGatewaySessionPolicy(ancestor.sessionId, agentDir)) return true;
  }
  return false;
}

export interface GatewayDelegationBrokerEntry {
  issue(): Promise<{ token: string } | undefined>;
}

const BROKER_SYMBOL = Symbol.for("pi.gateway.delegationBroker");

function brokerEntries(): Map<string, GatewayDelegationBrokerEntry> {
  const holder = globalThis as unknown as Record<symbol, Map<string, GatewayDelegationBrokerEntry> | undefined>;
  const existing = holder[BROKER_SYMBOL];
  if (existing) return existing;
  const entries = new Map<string, GatewayDelegationBrokerEntry>();
  holder[BROKER_SYMBOL] = entries;
  return entries;
}

export function registerDelegationBroker(sessionId: string, entry: GatewayDelegationBrokerEntry): void {
  if (!isValidGatewaySessionId(sessionId)) return;
  brokerEntries().set(sessionId, entry);
}

export function unregisterDelegationBroker(sessionId: string, entry: GatewayDelegationBrokerEntry): void {
  const entries = brokerEntries();
  if (entries.get(sessionId) === entry) entries.delete(sessionId);
}

/** In-process handoff for a spawner that creates a separate child process: the parent session issues the grant. */
export async function requestGatewayDelegationToken(parentSessionId: unknown): Promise<{ token: string } | undefined> {
  if (!isValidGatewaySessionId(parentSessionId)) return undefined;
  const entry = brokerEntries().get(parentSessionId);
  if (!entry) return undefined;
  try {
    return await entry.issue();
  } catch {
    return undefined;
  }
}
