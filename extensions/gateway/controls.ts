import type { GatewayRoute } from "./contract.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export const GATEWAY_REPLAY_FIELD = "gatewayReplayItems";
export const GATEWAY_REPLAY_ROUTE_FIELD = "gatewayReplayRoute";
export const GATEWAY_PERSISTENT_DEADLINE = "24h";
export const GATEWAY_PERSISTENT_CLOCK = Object.freeze({ type: "hosted" });
export const GATEWAY_CLOCK_TOOL = Object.freeze({ type: "clock" });
export const GATEWAY_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";
export const GATEWAY_REPLAY_MAX_ITEMS = 64;
export const GATEWAY_REPLAY_MAX_BYTES = 256 * 1024;

const KNOWN_RESPONSE_ITEM_TYPES = new Set(["reasoning", "message", "function_call", "custom_tool_call"]);

export interface GatewayRouteControls {
  readonly fast: boolean;
  readonly persistent: boolean;
}

export const GATEWAY_CONTROLS_OFF: GatewayRouteControls = Object.freeze({ fast: false, persistent: false });

export interface GatewayRouteIdentity {
  readonly origin: string;
  readonly provider: string;
  readonly operation: string;
  readonly routeId: string;
  readonly model: string;
}

export interface GatewayControlEntry {
  readonly identity: GatewayRouteIdentity;
  readonly controls: GatewayRouteControls;
}

export function gatewayRouteIdentity(origin: string, route: Pick<GatewayRoute, "provider" | "operation" | "route_id" | "model">): GatewayRouteIdentity {
  return Object.freeze({
    origin,
    provider: route.provider,
    operation: route.operation,
    routeId: route.route_id,
    model: route.model,
  });
}

function validIdentityPart(value: unknown, max = 300): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function parseGatewayRouteIdentity(value: unknown): GatewayRouteIdentity | undefined {
  if (!isRecord(value)) return undefined;
  if (!validIdentityPart(value.origin) || !validIdentityPart(value.provider) || !validIdentityPart(value.operation)
    || !validIdentityPart(value.routeId) || !validIdentityPart(value.model)) return undefined;
  return Object.freeze({
    origin: value.origin,
    provider: value.provider,
    operation: value.operation,
    routeId: value.routeId,
    model: value.model,
  });
}

export function sameGatewayRouteIdentity(left: GatewayRouteIdentity | undefined, right: GatewayRouteIdentity | undefined): boolean {
  return !!left && !!right && left.origin === right.origin && left.provider === right.provider
    && left.operation === right.operation && left.routeId === right.routeId && left.model === right.model;
}

export class GatewayControlStore {
  private readonly entries = new Map<string, GatewayControlEntry>();

  snapshot(sessionId: string): GatewayControlEntry | undefined {
    const entry = this.entries.get(sessionId);
    return entry ? Object.freeze({ identity: entry.identity, controls: entry.controls }) : undefined;
  }

  resolve(sessionId: string, identity: GatewayRouteIdentity): GatewayRouteControls {
    const entry = this.entries.get(sessionId);
    if (!entry || !sameGatewayRouteIdentity(entry.identity, identity)) return GATEWAY_CONTROLS_OFF;
    return entry.controls;
  }

  private write(sessionId: string, identity: GatewayRouteIdentity, next: GatewayRouteControls): GatewayRouteControls {
    const frozen = Object.freeze({ fast: next.fast, persistent: next.persistent });
    if (!frozen.fast && !frozen.persistent) this.entries.delete(sessionId);
    else this.entries.set(sessionId, Object.freeze({ identity: Object.freeze({ ...identity }), controls: frozen }));
    return frozen;
  }

  setFast(sessionId: string, identity: GatewayRouteIdentity, enabled: boolean): GatewayRouteControls {
    const current = this.resolve(sessionId, identity);
    return this.write(sessionId, identity, { fast: enabled, persistent: enabled ? false : current.persistent });
  }

  setPersistent(sessionId: string, identity: GatewayRouteIdentity, enabled: boolean): GatewayRouteControls {
    const current = this.resolve(sessionId, identity);
    return this.write(sessionId, identity, { fast: enabled ? false : current.fast, persistent: enabled });
  }

  prune(keep: (identity: GatewayRouteIdentity) => boolean): void {
    for (const [sessionId, entry] of this.entries) {
      if (!keep(entry.identity)) this.entries.delete(sessionId);
    }
  }

  clear(sessionId?: string): void {
    if (sessionId === undefined) this.entries.clear();
    else this.entries.delete(sessionId);
  }
}

export interface GatewayThinkingInput {
  readonly thinkingLevel?: string;
  readonly reasoningEffort?: string;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
}

export interface GatewayRequestedThinking {
  readonly level: string;
  readonly effort?: string;
  readonly unconfirmed: boolean;
}

function isDisabledLevel(value: string | undefined): boolean {
  return value === undefined || value === "" || value === "off" || value === "none";
}

export function resolveRequestedThinking(input: GatewayThinkingInput | undefined): GatewayRequestedThinking | undefined {
  if (!input) return undefined;
  if (typeof input.reasoningEffort === "string" && !isDisabledLevel(input.reasoningEffort)) {
    return { level: input.thinkingLevel ?? input.reasoningEffort, effort: input.reasoningEffort, unconfirmed: false };
  }
  if (typeof input.thinkingLevel !== "string" || isDisabledLevel(input.thinkingLevel)) return undefined;
  const level = input.thinkingLevel;
  const map = input.thinkingLevelMap;
  const hasMapping = !!map && Object.prototype.hasOwnProperty.call(map, level);
  const mapped = hasMapping ? map![level] : level;
  if (mapped === null) return { level, unconfirmed: true };
  if (typeof mapped === "string" && mapped.length > 0) return { level, effort: mapped, unconfirmed: false };
  return { level, effort: level, unconfirmed: false };
}

export type GatewayControlDenialCode =
  | "control_conflict"
  | "fast_unsupported"
  | "persistent_unsupported"
  | "thinking_unsupported";

export interface GatewayControlDenial {
  readonly code: GatewayControlDenialCode;
  readonly reason: string;
}

export interface GatewayControlEvaluationInput {
  readonly route: GatewayRoute;
  readonly api: string;
  readonly controls: GatewayRouteControls;
  readonly thinking?: GatewayThinkingInput;
}

export function evaluateGatewayRouteControls(input: GatewayControlEvaluationInput): GatewayControlDenial | undefined {
  const { route, api, controls } = input;
  if (controls.fast && controls.persistent) {
    return { code: "control_conflict", reason: "Fast mode and Persistent reasoning cannot be combined in one Gateway request." };
  }
  if (controls.fast) {
    if (route.fast !== true) {
      return {
        code: "fast_unsupported",
        reason: `Fast mode is not confirmed by the authorized route "${route.route_id}"; the route catalog reports fast=false, so no priority tier was requested.`,
      };
    }
    return undefined;
  }
  if (controls.persistent) {
    if (route.persistent !== true) {
      return {
        code: "persistent_unsupported",
        reason: `Persistent reasoning is not confirmed by the authorized route "${route.route_id}"; the route catalog reports persistent=false, so no persistent turn was opened.`,
      };
    }
    if (api !== "openai-responses") {
      return {
        code: "persistent_unsupported",
        reason: `Persistent reasoning requires the native Responses operation; the authorized route "${route.route_id}" cannot carry it.`,
      };
    }
    return undefined;
  }
  const requested = resolveRequestedThinking(input.thinking);
  if (!requested) return undefined;
  if (requested.unconfirmed) {
    return {
      code: "thinking_unsupported",
      reason: `Thinking level "${requested.level}" is not confirmed by the authorized route "${route.route_id}".`,
    };
  }
  const effort = requested.effort;
  if (!effort || !route.efforts.includes(effort)) {
    return {
      code: "thinking_unsupported",
      reason: `Thinking level "${requested.level}" is not confirmed by the authorized route "${route.route_id}"; confirmed efforts: ${route.efforts.join(", ") || "none"}.`,
    };
  }
  return undefined;
}

export interface GatewayReplayAnchor {
  readonly id?: string;
  readonly callId?: string;
}

export interface GatewayReplayRecord {
  readonly item: JsonRecord;
  readonly after?: GatewayReplayAnchor;
  readonly before?: GatewayReplayAnchor;
}

function anchorOf(item: JsonRecord): GatewayReplayAnchor | undefined {
  const id = typeof item.id === "string" && item.id.length > 0 && item.id.length <= 200 ? item.id : undefined;
  const callId = typeof item.call_id === "string" && item.call_id.length > 0 && item.call_id.length <= 200 ? item.call_id : undefined;
  if (id) return { id, ...(callId ? { callId } : {}) };
  if (callId) return { callId };
  return undefined;
}

function cloneJsonRecord(value: JsonRecord): { clone: JsonRecord; bytes: number } | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") return undefined;
    const clone = JSON.parse(serialized) as unknown;
    if (!isRecord(clone)) return undefined;
    return { clone, bytes: Buffer.byteLength(serialized, "utf8") };
  } catch {
    return undefined;
  }
}

export interface GatewayResponseItemHint {
  readonly item: unknown;
  readonly index?: number;
}

export function selectGatewayResponseOutput(trace: {
  readonly terminalOutput?: unknown;
  readonly responseItems?: readonly GatewayResponseItemHint[];
}): unknown[] {
  if (Array.isArray(trace.terminalOutput) && trace.terminalOutput.length > 0) return trace.terminalOutput;
  const hints = Array.isArray(trace.responseItems) ? [...trace.responseItems] : [];
  if (hints.some((entry) => typeof entry.index === "number")) {
    hints.sort((left, right) => (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER));
  }
  return hints.map((entry) => entry.item);
}

export function deriveGatewayReplayRecords(output: readonly unknown[]): GatewayReplayRecord[] {
  const records: GatewayReplayRecord[] = [];
  let totalBytes = 0;
  for (let index = 0; index < output.length; index += 1) {
    const item = output[index];
    if (!isRecord(item)) continue;
    const type = item.type;
    if (typeof type !== "string" || KNOWN_RESPONSE_ITEM_TYPES.has(type)) continue;
    let after: GatewayReplayAnchor | undefined;
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      const candidate = output[previous];
      if (!isRecord(candidate)) continue;
      const candidateType = candidate.type;
      if (typeof candidateType !== "string" || !KNOWN_RESPONSE_ITEM_TYPES.has(candidateType)) continue;
      after = anchorOf(candidate);
      if (after) break;
    }
    let before: GatewayReplayAnchor | undefined;
    for (let next = index + 1; next < output.length; next += 1) {
      const candidate = output[next];
      if (!isRecord(candidate)) continue;
      const candidateType = candidate.type;
      if (typeof candidateType !== "string" || !KNOWN_RESPONSE_ITEM_TYPES.has(candidateType)) continue;
      before = anchorOf(candidate);
      if (before) break;
    }
    if (!after && !before) continue;
    if (records.length >= GATEWAY_REPLAY_MAX_ITEMS) break;
    const cloned = cloneJsonRecord(item);
    if (!cloned) continue;
    if (totalBytes + cloned.bytes > GATEWAY_REPLAY_MAX_BYTES) break;
    totalBytes += cloned.bytes;
    records.push({
      item: cloned.clone,
      ...(after ? { after } : {}),
      ...(before ? { before } : {}),
    });
  }
  return records;
}

function parseAnchor(value: unknown): GatewayReplayAnchor | undefined {
  if (!isRecord(value)) return undefined;
  const id = typeof value.id === "string" && value.id.length > 0 && value.id.length <= 200 ? value.id : undefined;
  const callId = typeof value.callId === "string" && value.callId.length > 0 && value.callId.length <= 200 ? value.callId : undefined;
  if (!id && !callId) return undefined;
  return { ...(id ? { id } : {}), ...(callId ? { callId } : {}) };
}

function parseReplayRecord(value: unknown): GatewayReplayRecord | undefined {
  if (!isRecord(value) || !isRecord(value.item)) return undefined;
  const cloned = cloneJsonRecord(value.item);
  if (!cloned) return undefined;
  const after = parseAnchor(value.after);
  const before = parseAnchor(value.before);
  if (!after && !before) return undefined;
  return { item: cloned.clone, ...(after ? { after } : {}), ...(before ? { before } : {}) };
}

function collectReplayRecords(messages: readonly unknown[] | undefined, identity: GatewayRouteIdentity | undefined): GatewayReplayRecord[] {
  if (!Array.isArray(messages) || !identity) return [];
  const records: GatewayReplayRecord[] = [];
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant") continue;
    const storedIdentity = parseGatewayRouteIdentity(message[GATEWAY_REPLAY_ROUTE_FIELD]);
    if (!sameGatewayRouteIdentity(storedIdentity, identity)) continue;
    const stored = message[GATEWAY_REPLAY_FIELD];
    if (!Array.isArray(stored)) continue;
    for (const entry of stored) {
      if (records.length >= GATEWAY_REPLAY_MAX_ITEMS) return records;
      const record = parseReplayRecord(entry);
      if (record) records.push(record);
    }
  }
  return records;
}

function matchesAnchor(item: unknown, anchor: GatewayReplayAnchor): boolean {
  if (!isRecord(item)) return false;
  if (anchor.id !== undefined && item.id === anchor.id) return true;
  if (anchor.callId !== undefined && item.call_id === anchor.callId) return true;
  return false;
}

function applyReplayRecords(input: readonly unknown[], messages: readonly unknown[] | undefined, identity: GatewayRouteIdentity | undefined): unknown[] {
  const records = collectReplayRecords(messages, identity);
  if (records.length === 0) return [...input];
  const items = [...input];
  const seen = new Set<string>();
  for (const item of items) {
    try {
      const serialized = JSON.stringify(item);
      if (typeof serialized === "string") seen.add(serialized);
    } catch {
      continue;
    }
  }
  const inserted = new Set<unknown>();
  for (const record of records) {
    let serialized: string;
    try {
      serialized = JSON.stringify(record.item);
    } catch {
      continue;
    }
    if (seen.has(serialized)) continue;
    let placed = false;
    if (record.after) {
      const anchorIndex = items.findIndex((entry) => matchesAnchor(entry, record.after!));
      if (anchorIndex >= 0) {
        let position = anchorIndex + 1;
        while (position < items.length && inserted.has(items[position])) position += 1;
        items.splice(position, 0, record.item);
        inserted.add(record.item);
        seen.add(serialized);
        placed = true;
      }
    }
    if (!placed && record.before) {
      const anchorIndex = items.findIndex((entry) => matchesAnchor(entry, record.before!));
      if (anchorIndex >= 0) {
        let position = anchorIndex;
        while (position > 0 && inserted.has(items[position - 1])) position -= 1;
        items.splice(position, 0, record.item);
        inserted.add(record.item);
        seen.add(serialized);
      }
    }
  }
  return items;
}

function ensureEncryptedReasoningInclude(next: JsonRecord): void {
  const current = Array.isArray(next.include) ? next.include.filter((entry) => typeof entry === "string") as string[] : [];
  const seen = new Set<string>();
  const include: string[] = [];
  for (const entry of current) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    include.push(entry);
  }
  if (!seen.has(GATEWAY_ENCRYPTED_REASONING_INCLUDE)) include.push(GATEWAY_ENCRYPTED_REASONING_INCLUDE);
  next.include = include;
}

function isClockTool(tool: unknown): boolean {
  return isRecord(tool) && tool.type === "clock";
}

function ensureSingleClockTool(next: JsonRecord): void {
  const current = Array.isArray(next.tools) ? [...next.tools] : [];
  const tools: unknown[] = [];
  let clockSeen = false;
  for (const tool of current) {
    if (!isClockTool(tool)) {
      tools.push(tool);
      continue;
    }
    if (clockSeen) continue;
    clockSeen = true;
    tools.push(tool);
  }
  if (!clockSeen) tools.push({ ...GATEWAY_CLOCK_TOOL });
  next.tools = tools;
}

function stripConflictingEffortUpdates(next: JsonRecord): void {
  if (!Array.isArray(next.input)) return;
  const items: unknown[] = [];
  for (const entry of next.input) {
    if (!isRecord(entry) || entry.type !== "configuration_update") {
      items.push(entry);
      continue;
    }
    const updated: JsonRecord = { ...entry };
    if (isRecord(updated.reasoning)) {
      const reasoning: JsonRecord = { ...updated.reasoning };
      delete reasoning.effort;
      delete reasoning.experimental;
      if (Object.keys(reasoning).length === 0) delete updated.reasoning;
      else updated.reasoning = reasoning;
    }
    const keys = Object.keys(updated).filter((key) => key !== "type");
    if (keys.length === 0) continue;
    items.push(updated);
  }
  next.input = items;
}

function applyPersistentControls(next: JsonRecord): void {
  delete next.fast;
  delete next.ultrafast;
  delete next.service_tier;
  const reasoning: JsonRecord = isRecord(next.reasoning) ? { ...next.reasoning } : {};
  delete reasoning.effort;
  reasoning.experimental = {
    persistent: {
      deadline: GATEWAY_PERSISTENT_DEADLINE,
      clock: { ...GATEWAY_PERSISTENT_CLOCK },
    },
  };
  next.reasoning = reasoning;
  ensureEncryptedReasoningInclude(next);
  ensureSingleClockTool(next);
  stripConflictingEffortUpdates(next);
}

function applyFastControls(next: JsonRecord): void {
  delete next.ultrafast;
  delete next.service_tier;
  if (isRecord(next.reasoning)) {
    const reasoning: JsonRecord = { ...next.reasoning };
    delete reasoning.effort;
    if (Object.keys(reasoning).length === 0) delete next.reasoning;
    else next.reasoning = reasoning;
  }
  next.fast = true;
}

export interface GatewayApplyControlsInput {
  readonly route: GatewayRoute;
  readonly identity?: GatewayRouteIdentity;
  readonly api: string;
  readonly controls: GatewayRouteControls;
  readonly messages?: readonly unknown[];
}

export function applyGatewayRouteControls(payload: unknown, input: GatewayApplyControlsInput): unknown {
  if (!isRecord(payload)) return payload;
  const next: JsonRecord = { ...payload, model: input.route.model };
  const { controls, route, api } = input;
  if (controls.persistent && route.persistent === true && api === "openai-responses") {
    applyPersistentControls(next);
  } else if (controls.fast && route.fast === true) {
    applyFastControls(next);
  } else {
    delete next.fast;
    delete next.ultrafast;
  }
  if (api === "openai-responses" && Array.isArray(next.input)) {
    next.input = applyReplayRecords(next.input, input.messages, input.identity);
  }
  return next;
}
