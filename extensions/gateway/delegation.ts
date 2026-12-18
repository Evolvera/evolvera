import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";

export const GATEWAY_DELEGATION_MAX_DEPTH = 4;
const MAX_SESSION_HEADER_BYTES = 16 * 1024;
const SESSION_FILE_SUFFIX = ".jsonl";
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export interface GatewaySessionHeader {
  readonly id: string;
  readonly parentSession?: string;
}

export function isValidGatewaySessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && SESSION_ID_PATTERN.test(value);
}

function readBoundedFirstLine(file: string): string | undefined {
  let handle: number | undefined;
  try {
    handle = openSync(file, "r");
    const stat = fstatSync(handle);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    const length = Math.min(stat.size, MAX_SESSION_HEADER_BYTES);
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
        // Closing a probe handle cannot fail a delegation decision.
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

function underAnyRoot(file: string, sessionsRoots: readonly string[]): boolean {
  for (const root of sessionsRoots) {
    const real = realPath(root);
    if (!real) continue;
    const prefix = real.endsWith(sep) ? real : `${real}${sep}`;
    if (file.startsWith(prefix)) return true;
  }
  return false;
}

/** Validated PI session header of a persisted session file under a session root. */
export function readGatewaySessionHeader(sessionFile: unknown, sessionsRoots: readonly string[]): GatewaySessionHeader | undefined {
  if (typeof sessionFile !== "string" || !sessionFile || !isAbsolute(sessionFile)) return undefined;
  if (!sessionFile.endsWith(SESSION_FILE_SUFFIX)) return undefined;
  const real = realPath(sessionFile);
  if (!real || !underAnyRoot(real, sessionsRoots)) return undefined;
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
  if (!basename(real).endsWith(`_${record.id}${SESSION_FILE_SUFFIX}`)) return undefined;
  const parentSession = typeof record.parentSession === "string" && record.parentSession.startsWith("/")
    ? record.parentSession
    : undefined;
  return { id: record.id, ...(parentSession ? { parentSession } : {}) };
}

export interface GatewayDelegationAncestor {
  readonly sessionId: string;
  readonly depth: number;
}

/**
 * Parent session chain of an isolated child, derived only from validated session
 * headers under the session root. Cycles and unbounded chains stop at the limit.
 */
export function gatewayDelegationAncestors(parentSession: unknown, sessionsRoots: readonly string[]): readonly GatewayDelegationAncestor[] {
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
