import { createHash } from "node:crypto";
import { GatewayError, type GatewayClient } from "./client.js";
import type { GatewayCatalogProfile } from "./catalog.js";
import {
  GATEWAY_RECOVERY_ENTRY_TYPE,
  GATEWAY_RECOVERY_MAX_RETRIES,
  type GatewayJobEvent,
  type GatewayJobEventsResult,
  type GatewayJobState,
  type GatewayRequestStatus,
} from "./contract.js";
import type { GatewayInferenceRouteRef } from "./inference-state.js";
import {
  acquireRecoveryClaim,
  gatewayRecoveryClaimKey,
  releaseRecoveryClaim,
  settleRecoveryClaim,
  type GatewayRecoveryClaimHandle,
} from "./recovery-claim.js";

export type { GatewayJobEvent, GatewayJobState, GatewayRequestStatus } from "./contract.js";

export type GatewayRecoveryCheckpointState = "pending" | "cancel_pending" | "completed" | "failed" | "aborted";

export interface GatewayRecoveryCheckpoint {
  readonly version: 1;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly route: GatewayInferenceRouteRef;
  readonly origin: string;
  readonly account: string;
  readonly credentialRef: string;
  readonly sessionId: string;
  readonly branchLeafId: string | null;
  readonly logicalId?: string;
  readonly cursor?: string;
  readonly confirmedSequence?: number;
  readonly state: GatewayRecoveryCheckpointState;
  readonly updatedAt: number;
}

export interface GatewayRecoverySession {
  readonly sessionId: string;
  readonly leafId: string | null;
}

export interface GatewayRecoveryStreamContext {
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly logicalId?: string;
  readonly cursor?: string;
  readonly deliveredEvents: number;
  readonly profile: GatewayCatalogProfile;
  readonly route: GatewayInferenceRouteRef;
  readonly signal?: AbortSignal;
  readonly phase: "pre-headers" | "stream";
}

export interface GatewayRecoveryStreamReconnect {
  readonly stream: ReadableStream<Uint8Array>;
  readonly requestId: string;
  readonly logicalId?: string;
  readonly jobId: string;
  readonly status: string;
}

export interface GatewayRecoveryUnavailable {
  readonly code: string;
  readonly detail: string;
  readonly terminal?: boolean;
  readonly terminalState?: "failed" | "aborted";
  readonly status?: string;
}

export interface GatewayRecoveryStreamOutcome {
  readonly reconnect?: GatewayRecoveryStreamReconnect;
  readonly unavailable?: GatewayRecoveryUnavailable;
}

export interface GatewayRecoveryReplayPlan {
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly logicalId?: string;
  readonly jobId: string;
  readonly after: number;
  readonly route: GatewayInferenceRouteRef;
}

export interface GatewayRecoveryInferenceHooks {
  onBeforeSend(input: { stepId: string; idempotencyKey: string; route: GatewayInferenceRouteRef; profile: GatewayCatalogProfile }): void;
  onLogicalId(input: { stepId: string; logicalId: string }): void;
  onTerminal(input: { stepId: string; state: "completed" | "failed" | "aborted" }): void;
  recoverStream(input: GatewayRecoveryStreamContext): Promise<GatewayRecoveryStreamOutcome | undefined>;
  onExplicitAbort(input: { stepId: string; idempotencyKey: string; logicalId?: string; profile: GatewayCatalogProfile; route: GatewayInferenceRouteRef }): void;
  takeReplay(input: { profile: GatewayCatalogProfile; route: GatewayInferenceRouteRef }): GatewayRecoveryReplayPlan | undefined;
  openReplay(input: { plan: GatewayRecoveryReplayPlan; profile: GatewayCatalogProfile; signal?: AbortSignal }): Promise<GatewayRecoveryStreamReconnect | undefined>;
  onReplaySettled(input: { plan: GatewayRecoveryReplayPlan; outcome: "completed" | "failed" | "aborted" }): void;
  releaseClaim(stepId: string): void;
}

export type GatewayRecoveryResume =
  | { readonly kind: "stream"; readonly stream: ReadableStream<Uint8Array>; readonly requestId: string }
  | { readonly kind: "cancel-pending"; readonly status: string }
  | { readonly kind: "uncertain"; readonly status: string }
  | { readonly kind: "unavailable"; readonly reason: string; readonly terminal?: boolean };

export interface GatewayRecoveryWaitResult {
  readonly kind: "status" | "not-found" | "timeout" | "cancelled" | "error";
  readonly status?: GatewayRequestStatus;
  readonly requestId?: string;
  readonly code?: string;
  readonly detail?: string;
}

export interface GatewayRecoveryCancelOutcome {
  readonly kind: "confirmed" | "pending" | "not-cancellable" | "not-found" | "unavailable" | "cancelled";
  readonly status?: string;
  readonly requestId?: string;
  readonly detail?: string;
}

const TOOL_CALL_ID_LIMIT = 200;

export function gatewayRecoveryCredentialRef(credential: string): string {
  return createHash("sha256").update(`pi.gateway.credential-ref.v1:${credential}`).digest("hex").slice(0, 32);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function parseRecoveryCheckpoint(value: unknown): GatewayRecoveryCheckpoint | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const route = record.route;
  const state = record.state;
  if (record.version !== 1
    || !boundedString(record.stepId, 128)
    || !boundedString(record.idempotencyKey, 200)
    || !route || typeof route !== "object" || Array.isArray(route)
    || !boundedString((route as Record<string, unknown>).provider, 128)
    || !boundedString((route as Record<string, unknown>).operation, 128)
    || !boundedString((route as Record<string, unknown>).routeId, 200)
    || !boundedString((route as Record<string, unknown>).model, 200)
    || !boundedString(record.origin, 2048)
    || typeof record.account !== "string" || !/^[a-f0-9]{64}$/.test(record.account)
    || typeof record.credentialRef !== "string" || !/^[a-f0-9]{32}$/.test(record.credentialRef)
    || !boundedString(record.sessionId, 200)
    || !(record.branchLeafId === null || boundedString(record.branchLeafId, 128))
    || !(record.logicalId === undefined || boundedString(record.logicalId, 200))
    || !(record.cursor === undefined || boundedString(record.cursor, 500))
    || !(record.confirmedSequence === undefined || (typeof record.confirmedSequence === "number" && Number.isSafeInteger(record.confirmedSequence) && record.confirmedSequence >= 0))
    || !(state === "pending" || state === "cancel_pending" || state === "completed" || state === "failed" || state === "aborted")
    || typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) {
    return undefined;
  }
  const routeRecord = route as Record<string, unknown>;
  let origin: string;
  try {
    origin = new URL(String(record.origin)).origin;
  } catch {
    return undefined;
  }
  return {
    version: 1,
    stepId: record.stepId,
    idempotencyKey: record.idempotencyKey,
    route: {
      provider: String(routeRecord.provider),
      operation: String(routeRecord.operation),
      routeId: String(routeRecord.routeId),
      model: String(routeRecord.model),
    },
    origin,
    account: record.account,
    credentialRef: record.credentialRef,
    sessionId: record.sessionId,
    branchLeafId: record.branchLeafId === null ? null : String(record.branchLeafId),
    ...(record.logicalId !== undefined ? { logicalId: String(record.logicalId) } : {}),
    ...(record.cursor !== undefined ? { cursor: String(record.cursor) } : {}),
    ...(record.confirmedSequence !== undefined ? { confirmedSequence: record.confirmedSequence as number } : {}),
    state,
    updatedAt: record.updatedAt,
  };
}

export interface GatewayRecoveryBranchEntry {
  readonly id?: string;
  readonly parentId?: string | null;
  readonly type?: string;
  readonly customType?: string;
  readonly data?: unknown;
  readonly message?: { readonly role?: string; readonly content?: unknown; readonly toolCallId?: string };
}

export interface GatewayRecoveryRestoreInput {
  readonly branch: readonly GatewayRecoveryBranchEntry[];
  readonly profile: GatewayCatalogProfile;
  readonly sessionId: string;
}

export interface GatewayRecoveryRestore {
  readonly checkpoint?: GatewayRecoveryCheckpoint;
  readonly reason?: "none" | "identity" | "credential" | "branch" | "session";
}

export function gatewayCheckpointMatchesProfile(checkpoint: GatewayRecoveryCheckpoint, profile: GatewayCatalogProfile): boolean {
  return checkpoint.origin === profile.origin
    && checkpoint.account === profile.account
    && checkpoint.credentialRef === gatewayRecoveryCredentialRef(profile.credential);
}

export function restorePendingRecovery(input: GatewayRecoveryRestoreInput): GatewayRecoveryRestore {
  const { branch, profile, sessionId } = input;
  const branchIds = new Set<string>();
  for (const entry of branch) if (typeof entry.id === "string") branchIds.add(entry.id);
  const latest = new Map<string, GatewayRecoveryCheckpoint>();
  let latestCheckpoint: GatewayRecoveryCheckpoint | undefined;
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== GATEWAY_RECOVERY_ENTRY_TYPE) continue;
    const checkpoint = parseRecoveryCheckpoint(entry.data);
    if (!checkpoint) continue;
    latest.set(checkpoint.stepId, checkpoint);
    latestCheckpoint = checkpoint;
  }
  if (!latestCheckpoint) return { reason: "none" };
  const pending = [...latest.values()].filter((checkpoint) => checkpoint.state === "pending" || checkpoint.state === "cancel_pending");
  if (pending.length === 0) return { reason: "none" };
  const candidate = pending[pending.length - 1];
  if (candidate.sessionId !== sessionId) return { reason: "session" };
  if (candidate.origin !== profile.origin || candidate.account !== profile.account) return { reason: "identity" };
  if (candidate.credentialRef !== gatewayRecoveryCredentialRef(profile.credential)) return { reason: "credential" };
  if (candidate.branchLeafId !== null && !branchIds.has(candidate.branchLeafId)) return { reason: "branch" };
  return { checkpoint: candidate };
}

export function recoveryBranchToolCalls(branch: readonly GatewayRecoveryBranchEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      for (const part of message.toolCallId.split("|")) if (part) ids.add(part);
      continue;
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== "object" || Array.isArray(block)) continue;
        const record = block as Record<string, unknown>;
        if (record.type === "toolCall" && typeof record.id === "string") {
          for (const part of record.id.split("|")) if (part && part.length <= TOOL_CALL_ID_LIMIT) ids.add(part);
        }
      }
    }
  }
  return ids;
}

export function recoveryEventsToolCalls(events: readonly GatewayJobEvent[], after: number): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.sequence <= after) continue;
    for (const id of event.toolCallIds) if (typeof id === "string" && id.length > 0 && id.length <= TOOL_CALL_ID_LIMIT) ids.add(id);
  }
  return ids;
}

export function overlappingToolCalls(eventCallIds: ReadonlySet<string>, persisted: ReadonlySet<string>): string[] {
  const overlap: string[] = [];
  for (const id of eventCallIds) if (persisted.has(id)) overlap.push(id);
  return overlap;
}

export function liveResumeAfter(input: { cursor?: string; deliveredEvents: number }, events: readonly GatewayJobEvent[]): number {
  if (input.cursor) {
    const match = events.find((event) => event.cursor !== null && event.cursor === input.cursor);
    if (match) return match.sequence;
  }
  if (input.deliveredEvents <= 0) return 0;
  const max = events.reduce((value, event) => Math.max(value, event.sequence), 0);
  return max > 0 ? Math.min(input.deliveredEvents, max) : input.deliveredEvents;
}

export interface GatewayRecoveryTiming {
  readonly pollIntervalMs: number;
  readonly waitTimeoutMs: number;
}

export const GATEWAY_RECOVERY_TIMING: GatewayRecoveryTiming = Object.freeze({
  pollIntervalMs: 200,
  waitTimeoutMs: 60_000,
});

export function recoveryTiming(overrides: Partial<GatewayRecoveryTiming> | undefined): GatewayRecoveryTiming {
  const pollIntervalMs = Number.isSafeInteger(overrides?.pollIntervalMs) && overrides!.pollIntervalMs! > 0
    ? Math.min(overrides!.pollIntervalMs!, 5_000)
    : GATEWAY_RECOVERY_TIMING.pollIntervalMs;
  const waitTimeoutMs = Number.isSafeInteger(overrides?.waitTimeoutMs) && overrides!.waitTimeoutMs! > 0
    ? Math.min(overrides!.waitTimeoutMs!, 600_000)
    : GATEWAY_RECOVERY_TIMING.waitTimeoutMs;
  return { pollIntervalMs, waitTimeoutMs };
}

export function recoveryStageLabel(retry: number, maxRetries: number): string {
  const max = Math.max(1, Math.min(maxRetries || GATEWAY_RECOVERY_MAX_RETRIES, GATEWAY_RECOVERY_MAX_RETRIES));
  const current = Math.max(1, Math.min(retry, max));
  return `Retomando ${current}/${max}`;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface GatewayRecoveryLookupInput {
  readonly logicalId?: string;
  readonly idempotencyKey: string;
}

export async function readRecoveryStatus(
  client: GatewayClient,
  input: GatewayRecoveryLookupInput,
  signal?: AbortSignal,
): Promise<{ kind: "status"; status: GatewayRequestStatus } | { kind: "not-found" }> {
  try {
    const result = input.logicalId
      ? await client.readRequest(input.logicalId, { ...(signal ? { signal } : {}) })
      : await client.readRequestByKey(input.idempotencyKey, { ...(signal ? { signal } : {}) });
    const status = result.value;
    if (!status) throw new GatewayError("Gateway did not return request recovery metadata.", { code: "invalid_contract" });
    return { kind: "status", status: input.logicalId ? { ...status, id: status.id ?? input.logicalId } : status };
  } catch (error) {
    if (error instanceof GatewayError && error.code === "not_found") return { kind: "not-found" };
    throw error;
  }
}

export async function waitForRecoveryStatus(
  client: GatewayClient,
  input: GatewayRecoveryLookupInput,
  options: {
    readonly timing: GatewayRecoveryTiming;
    readonly signal?: AbortSignal;
    readonly onStage?: (retry: number, maxRetries: number) => void;
    readonly now?: () => number;
  },
): Promise<GatewayRecoveryWaitResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timing.waitTimeoutMs;
  for (;;) {
    if (options.signal?.aborted) return { kind: "cancelled" };
    let lookup: { kind: "status"; status: GatewayRequestStatus } | { kind: "not-found" };
    try {
      lookup = await readRecoveryStatus(client, input, options.signal);
    } catch (error) {
      if (options.signal?.aborted) return { kind: "cancelled" };
      if (error instanceof GatewayError) {
        if (error.code === "cancelled") return { kind: "cancelled" };
        return { kind: "error", code: error.code, detail: error.message };
      }
      return { kind: "error", code: "recovery_error", detail: error instanceof Error ? error.message : "Recovery status lookup failed." };
    }
    if (lookup.kind === "not-found") return { kind: "not-found" };
    const status = lookup.status;
    if (status.status !== "recovering") return { kind: "status", status, ...(status.id ? { requestId: status.id } : {}) };
    const retry = Math.max(1, status.retry);
    options.onStage?.(retry, status.maxRetries);
    if (now() >= deadline) return { kind: "timeout", status, ...(status.id ? { requestId: status.id } : {}) };
    const waited = await abortableDelay(options.timing.pollIntervalMs, options.signal);
    if (!waited) return { kind: "cancelled" };
  }
}

export async function resumeRecoveryJob(
  client: GatewayClient,
  jobId: string,
  after: number,
  signal?: AbortSignal,
): Promise<GatewayRecoveryResume> {
  let result: GatewayJobEventsResult;
  try {
    result = await client.readJobEvents(jobId, after, { ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error instanceof GatewayError) {
      if (error.code === "not_found") return { kind: "unavailable", reason: "the Gateway has no job for this request" };
      if (error.code === "cancelled") throw error;
      return { kind: "unavailable", reason: `the Gateway job resume endpoint failed [${error.code}]` };
    }
    return { kind: "unavailable", reason: "the Gateway job resume endpoint failed" };
  }
  if (result.kind === "stream") return { kind: "stream", stream: result.body, requestId: result.requestId };
  if (result.kind === "cancel-pending") return { kind: "cancel-pending", status: result.status };
  if (result.kind === "uncertain") return { kind: "uncertain", status: result.status };
  const terminal = result.status === "failed" || result.status === "cancelled" || result.status === "expired" || result.status === "succeeded";
  return { kind: "unavailable", reason: `the job ended with status ${result.status} and has no safe event replay`, ...(terminal ? { terminal: true } : {}) };
}

async function waitForCancellationOutcome(
  client: GatewayClient,
  input: GatewayRecoveryLookupInput,
  timing: GatewayRecoveryTiming,
  now: () => number = Date.now,
): Promise<string | undefined> {
  const deadline = now() + timing.waitTimeoutMs;
  for (;;) {
    const lookup = await readRecoveryStatus(client, input, undefined).catch(() => undefined);
    if (!lookup || lookup.kind !== "status") return undefined;
    const status = lookup.status.status;
    if (status !== "cancel_pending" && status !== "recovering") return status;
    if (now() >= deadline) return undefined;
    const waited = await abortableDelay(timing.pollIntervalMs, undefined);
    if (!waited) return undefined;
  }
}

export async function cancelRecoveryJob(
  client: GatewayClient,
  input: GatewayRecoveryLookupInput,
  reason: string,
  signal?: AbortSignal,
): Promise<GatewayRecoveryCancelOutcome> {
  let requestId = input.logicalId;
  try {
    if (!requestId) {
      const lookup = await client.readRequestByKey(input.idempotencyKey, { ...(signal ? { signal } : {}) });
      requestId = lookup.value?.id;
      if (!requestId) return { kind: "not-found" };
    }
    const result = await client.cancelJob(requestId, reason, { ...(signal ? { signal } : {}) });
    const value = result.value;
    if (!value) return { kind: "unavailable", requestId, detail: "the Gateway returned no cancellation state" };
    if (value.confirmed) return { kind: "confirmed", status: value.status, requestId };
    const current = await readRecoveryStatus(client, { logicalId: requestId, idempotencyKey: input.idempotencyKey }, signal).catch(() => undefined);
    const status = current?.kind === "status" ? current.status.status : undefined;
    if (status === "cancelled") return { kind: "confirmed", status, requestId };
    if (status === "succeeded" || status === "failed" || status === "expired") {
      return { kind: "not-cancellable", status, requestId, detail: `the job already finished with status ${status}` };
    }
    if (value.pending) return { kind: "pending", status: value.status, requestId };
    return { kind: "not-cancellable", status: value.status, requestId, detail: `the Gateway reports ${value.status}` };
  } catch (error) {
    if (error instanceof GatewayError) {
      if (error.code === "not_found") return { kind: "not-found" };
      if (error.code === "cancelled") return { kind: "cancelled" };
      return { kind: "unavailable", ...(requestId ? { requestId } : {}), detail: `the cancellation request failed [${error.code}]` };
    }
    return { kind: "unavailable", ...(requestId ? { requestId } : {}), detail: "the cancellation request failed" };
  }
}

export interface GatewayRecoveryControllerOptions {
  readonly clientFor: (profile: GatewayCatalogProfile) => GatewayClient;
  readonly isProfileActive: (profile: GatewayCatalogProfile) => boolean;
  readonly appendEntry: (checkpoint: GatewayRecoveryCheckpoint) => void;
  readonly session: () => GatewayRecoverySession | undefined;
  readonly timing?: Partial<GatewayRecoveryTiming>;
  readonly status?: (text: string | undefined) => void;
  readonly notify?: (message: string, type?: "info" | "warning" | "error") => void;
  readonly claimDirectory?: () => string | undefined;
  readonly claimTtlMs?: number;
  readonly refreshBranch?: () => readonly GatewayRecoveryBranchEntry[] | undefined;
}

export type GatewayReplayPreparation =
  | { readonly kind: "replay"; readonly plan: GatewayRecoveryReplayPlan }
  | { readonly kind: "not-found" }
  | { readonly kind: "cancel-pending"; readonly requestId?: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "unavailable"; readonly code: string; readonly detail: string; readonly terminal?: boolean; readonly terminalState?: "failed" | "aborted"; readonly status?: string };

interface PreparedReplay {
  readonly plan: GatewayRecoveryReplayPlan;
  readonly origin: string;
  readonly account: string;
  readonly credentialRef: string;
}

export class GatewayRecoveryController implements GatewayRecoveryInferenceHooks {
  private readonly options: GatewayRecoveryControllerOptions;
  private readonly timing: GatewayRecoveryTiming;
  private readonly pending = new Map<string, GatewayRecoveryCheckpoint>();
  private readonly claimTtlMs?: number;
  private prepared?: PreparedReplay;
  private claim?: { readonly handle: GatewayRecoveryClaimHandle; readonly stepId: string };

  constructor(options: GatewayRecoveryControllerOptions) {
    this.options = options;
    this.timing = recoveryTiming(options.timing);
    if (Number.isSafeInteger(options.claimTtlMs) && (options.claimTtlMs ?? 0) > 0) this.claimTtlMs = options.claimTtlMs;
  }

  pendingForStep(stepId: string): GatewayRecoveryCheckpoint | undefined {
    return this.pending.get(stepId);
  }

  restorePending(checkpoint: GatewayRecoveryCheckpoint): void {
    if (checkpoint.state !== "pending" && checkpoint.state !== "cancel_pending") return;
    if (!this.pending.has(checkpoint.stepId)) this.pending.set(checkpoint.stepId, checkpoint);
  }

  completeStep(stepId: string): void {
    this.onTerminal({ stepId, state: "completed" });
  }

  markCancelPending(input: { stepId: string; requestId?: string; logicalId?: string }): void {
    const current = this.pending.get(input.stepId);
    if (!current) return;
    const logicalId = input.logicalId ?? input.requestId ?? current.logicalId;
    const next: GatewayRecoveryCheckpoint = {
      ...current,
      ...(logicalId ? { logicalId } : {}),
      state: "cancel_pending",
      updatedAt: Date.now(),
    };
    this.pending.set(next.stepId, next);
    this.options.appendEntry(next);
  }

  releaseClaim(stepId?: string): void {
    const claim = this.claim;
    if (!claim) return;
    if (stepId !== undefined && claim.stepId !== stepId) return;
    this.claim = undefined;
    releaseRecoveryClaim(claim.handle);
  }

  prepareForShutdown(): void {
    this.discardPreparedReplay();
    this.releaseClaim();
  }

  private settleClaim(outcome: string): void {
    const claim = this.claim;
    if (!claim) return;
    this.claim = undefined;
    settleRecoveryClaim(claim.handle, outcome);
  }

  onBeforeSend(input: {
    stepId: string;
    idempotencyKey: string;
    route: GatewayInferenceRouteRef;
    profile: GatewayCatalogProfile;
  }): void {
    const session = this.options.session();
    const checkpoint: GatewayRecoveryCheckpoint = {
      version: 1,
      stepId: input.stepId,
      idempotencyKey: input.idempotencyKey,
      route: { ...input.route },
      origin: input.profile.origin,
      account: input.profile.account,
      credentialRef: gatewayRecoveryCredentialRef(input.profile.credential),
      sessionId: session?.sessionId ?? "",
      branchLeafId: session?.leafId ?? null,
      state: "pending",
      updatedAt: Date.now(),
    };
    this.pending.set(checkpoint.stepId, checkpoint);
    this.options.appendEntry(checkpoint);
  }

  onLogicalId(input: { stepId: string; logicalId: string }): void {
    const current = this.pending.get(input.stepId);
    if (!current || current.logicalId === input.logicalId) return;
    const next: GatewayRecoveryCheckpoint = { ...current, logicalId: input.logicalId, updatedAt: Date.now() };
    this.pending.set(next.stepId, next);
    this.options.appendEntry(next);
  }

  onTerminal(input: { stepId: string; state: "completed" | "failed" | "aborted" }): void {
    const current = this.pending.get(input.stepId);
    if (current) {
      this.pending.delete(input.stepId);
      this.options.appendEntry({ ...current, state: input.state, updatedAt: Date.now() });
    }
    if (this.claim?.stepId === input.stepId) this.settleClaim(input.state);
  }

  async recoverStream(input: GatewayRecoveryStreamContext): Promise<GatewayRecoveryStreamOutcome | undefined> {
    if (!this.options.isProfileActive(input.profile)) return undefined;
    if (input.signal?.aborted) return undefined;
    let client: GatewayClient;
    try {
      client = this.options.clientFor(input.profile);
    } catch {
      return { unavailable: { code: "recovery_blocked", detail: "the Gateway client for recovery is not available" } };
    }
    const wait = await waitForRecoveryStatus(client, { ...(input.logicalId ? { logicalId: input.logicalId } : {}), idempotencyKey: input.idempotencyKey }, {
      timing: this.timing,
      ...(input.signal ? { signal: input.signal } : {}),
      onStage: (retry, maxRetries) => this.options.status?.(recoveryStageLabel(retry, maxRetries)),
    });
    this.options.status?.(undefined);
    if (wait.kind === "cancelled" || input.signal?.aborted) return undefined;
    if (!this.options.isProfileActive(input.profile)) return undefined;
    if (wait.kind === "error") {
      return { unavailable: { code: "recovery_blocked", detail: "the Gateway recovery metadata could not be read" } };
    }
    if (wait.kind === "not-found") {
      return undefined;
    }
    if (wait.kind === "timeout") {
      return { unavailable: { code: "recovery_blocked", detail: "the Gateway did not finish coordinating retries within the wait window" } };
    }
    const status = wait.status;
    const requestId = status.id ?? input.logicalId;
    if (!requestId) return { unavailable: { code: "recovery_blocked", detail: "the Gateway did not return a request ID" } };
    if (status.status === "cancel_pending") {
      return { unavailable: { code: "recovery_cancel_pending", detail: "cancellation is pending on the Gateway", status: status.status } };
    }
    const statusTerminal = status.status === "failed" || status.status === "cancelled" || status.status === "expired" ? status.status : undefined;
    if (statusTerminal) {
      return {
        unavailable: {
          code: "recovery_blocked",
          detail: `the Gateway reported terminal status ${statusTerminal} (resume_supported=${status.resumeSupported})`,
          terminal: true,
          terminalState: statusTerminal === "cancelled" ? "aborted" : "failed",
          status: statusTerminal,
        },
      };
    }
    if (!status.resumeSupported) {
      return {
        unavailable: {
          code: "recovery_blocked",
          detail: `the Gateway reports resume_supported=false for status ${status.status}`,
          ...(status.status === "succeeded" ? { terminal: true, terminalState: "failed" as const, status: status.status } : {}),
        },
      };
    }
    if (status.status !== "succeeded" && status.status !== "uncertain" && status.status !== "recovering") {
      return { unavailable: { code: "recovery_blocked", detail: `the Gateway reported status ${status.status}` } };
    }
    let job: GatewayJobState;
    try {
      const result = await client.readJob(requestId, { ...(input.signal ? { signal: input.signal } : {}) });
      if (!result.value) return { unavailable: { code: "recovery_blocked", detail: "the Gateway returned no job state" } };
      job = result.value;
    } catch (error) {
      if (input.signal?.aborted) return undefined;
      if (error instanceof GatewayError && error.code === "not_found") {
        return { unavailable: { code: "recovery_not_found", detail: "the Gateway has no job state for this request" } };
      }
      return { unavailable: { code: "recovery_blocked", detail: "the Gateway job state could not be read" } };
    }
    if (input.signal?.aborted || !this.options.isProfileActive(input.profile)) return undefined;
    if (job.status === "cancel_pending") {
      return { unavailable: { code: "recovery_cancel_pending", detail: "cancellation is pending on the Gateway", status: job.status } };
    }
    const jobTerminal = job.status === "failed" || job.status === "cancelled" || job.status === "expired" ? job.status : undefined;
    if (jobTerminal) {
      return {
        unavailable: {
          code: "recovery_blocked",
          detail: `the Gateway job ended with status ${jobTerminal} (resume_supported=${job.resumeSupported})`,
          terminal: true,
          terminalState: jobTerminal === "cancelled" ? "aborted" : "failed",
          status: jobTerminal,
        },
      };
    }
    if (!job.resumeSupported || (job.status !== "succeeded" && job.status !== "uncertain" && job.status !== "recovering" && job.status !== "running")) {
      return {
        unavailable: {
          code: "recovery_blocked",
          detail: `safe replay is not available for job status ${job.status}`,
          ...(job.status === "succeeded" ? { terminal: true, terminalState: "failed" as const, status: job.status } : {}),
        },
      };
    }
    const after = liveResumeAfter({ ...(input.cursor ? { cursor: input.cursor } : {}), deliveredEvents: input.deliveredEvents }, job.events);
    let resumed: GatewayRecoveryResume;
    try {
      resumed = await resumeRecoveryJob(client, requestId, after, input.signal);
    } catch {
      if (input.signal?.aborted) return undefined;
      return { unavailable: { code: "recovery_blocked", detail: "the Gateway job resume endpoint failed" } };
    }
    if (!this.options.isProfileActive(input.profile)) {
      if (resumed.kind === "stream") void resumed.stream.cancel().catch(() => undefined);
      return undefined;
    }
    if (resumed.kind === "stream") {
      return {
        reconnect: {
          stream: resumed.stream,
          requestId: resumed.requestId,
          logicalId: requestId,
          jobId: requestId,
          status: status.status,
        },
      };
    }
    if (resumed.kind === "cancel-pending") {
      return { unavailable: { code: "recovery_cancel_pending", detail: "cancellation is pending on the Gateway", status: resumed.status } };
    }
    if (resumed.kind === "uncertain") {
      return { unavailable: { code: "recovery_blocked", detail: "safe replay is not available; the job cannot resume from the confirmed cursor" } };
    }
    return { unavailable: { code: "recovery_blocked", detail: resumed.reason, ...(resumed.terminal ? { terminal: true, terminalState: "failed" as const } : {}) } };
  }

  onExplicitAbort(input: {
    stepId: string;
    idempotencyKey: string;
    logicalId?: string;
    profile: GatewayCatalogProfile;
    route: GatewayInferenceRouteRef;
  }): void {
    const checkpoint = this.pending.get(input.stepId);
    if (!checkpoint) return;
    const profile = input.profile;
    void (async () => {
      let client: GatewayClient;
      try {
        client = this.options.clientFor(profile);
      } catch {
        return;
      }
      const outcome = await cancelRecoveryJob(client, {
        ...(input.logicalId ? { logicalId: input.logicalId } : {}),
        idempotencyKey: input.idempotencyKey,
      }, "Explicit cancellation from PI", undefined);
      if (!this.options.isProfileActive(profile)) return;
      const reference = outcome.requestId ? ` Request ID: ${outcome.requestId}.` : "";
      if (outcome.kind === "confirmed") {
        this.onTerminal({ stepId: input.stepId, state: "aborted" });
        this.options.notify?.(`Gateway request cancelled and confirmed.${reference}`, "info");
        this.options.status?.(undefined);
        return;
      }
      if (outcome.kind === "pending") {
        const requestId = outcome.requestId ?? input.logicalId;
        const finalStatus = await waitForCancellationOutcome(client, {
          ...(requestId ? { logicalId: requestId } : {}),
          idempotencyKey: input.idempotencyKey,
        }, this.timing);
        if (!this.options.isProfileActive(profile)) {
          this.markCancelPending({ stepId: input.stepId, ...(requestId ? { requestId } : {}), ...(input.logicalId ? { logicalId: input.logicalId } : {}) });
          return;
        }
        if (finalStatus === "cancelled") {
          this.onTerminal({ stepId: input.stepId, state: "aborted" });
          this.options.notify?.(`Gateway request cancelled and confirmed.${reference}`, "info");
          this.options.status?.(undefined);
          return;
        }
        if (finalStatus === "succeeded" || finalStatus === "failed" || finalStatus === "expired") {
          this.onTerminal({ stepId: input.stepId, state: finalStatus === "succeeded" ? "aborted" : "failed" });
          this.options.notify?.(`Gateway request finished with status ${finalStatus} while cancellation was pending.${reference}`, "warning");
          this.options.status?.(undefined);
          return;
        }
        this.releaseClaim(input.stepId);
        this.markCancelPending({ stepId: input.stepId, ...(requestId ? { requestId } : {}), ...(input.logicalId ? { logicalId: input.logicalId } : {}) });
        this.options.notify?.(`Gateway cancellation pending; wait for state confirmation.${reference}`, "warning");
        this.options.status?.("Cancelamento pendente");
        return;
      }
      if (outcome.kind === "not-cancellable") {
        this.onTerminal({ stepId: input.stepId, state: outcome.status === "failed" || outcome.status === "expired" ? "failed" : "aborted" });
        const detail = outcome.status ? ` Current Gateway state: ${outcome.status}.` : "";
        this.options.notify?.(`Gateway request could not be cancelled.${detail}${reference}`, "warning");
        return;
      }
      if (outcome.kind === "not-found") {
        this.releaseClaim(input.stepId);
        this.options.notify?.(`Gateway has no cancellable record for this request; the outcome could not be confirmed.${reference}`, "warning");
        return;
      }
      if (outcome.kind === "unavailable") {
        this.releaseClaim(input.stepId);
        this.options.notify?.(`Gateway cancellation could not be confirmed.${reference}`, "warning");
      }
    })();
  }

  async prepareReplay(input: {
    checkpoint: GatewayRecoveryCheckpoint;
    profile: GatewayCatalogProfile;
    branch: readonly GatewayRecoveryBranchEntry[];
    signal?: AbortSignal;
  }): Promise<GatewayReplayPreparation> {
    if (!this.options.isProfileActive(input.profile)) return { kind: "unavailable", code: "profile_inactive", detail: "the Gateway profile is no longer active" };
    let client: GatewayClient;
    try {
      client = this.options.clientFor(input.profile);
    } catch {
      return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway client for recovery is not available" };
    }
    const branch = this.options.refreshBranch?.() ?? input.branch;
    const refreshed = restorePendingRecovery({ branch, profile: input.profile, sessionId: input.checkpoint.sessionId });
    if (!refreshed.checkpoint || refreshed.checkpoint.stepId !== input.checkpoint.stepId) return { kind: "cancelled" };
    const checkpoint = refreshed.checkpoint;
    const wait = await waitForRecoveryStatus(client, {
      ...(checkpoint.logicalId ? { logicalId: checkpoint.logicalId } : {}),
      idempotencyKey: checkpoint.idempotencyKey,
    }, {
      timing: this.timing,
      ...(input.signal ? { signal: input.signal } : {}),
      onStage: (retry, maxRetries) => this.options.status?.(recoveryStageLabel(retry, maxRetries)),
    });
    this.options.status?.(undefined);
    if (input.signal?.aborted) return { kind: "cancelled" };
    if (!this.options.isProfileActive(input.profile)) return { kind: "cancelled" };
    if (wait.kind === "cancelled") return { kind: "cancelled" };
    if (wait.kind === "error") return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway recovery metadata could not be read" };
    if (wait.kind === "not-found") return { kind: "not-found" };
    if (wait.kind === "timeout") return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway did not finish coordinating retries within the wait window" };
    const status = wait.status;
    const requestId = status.id ?? checkpoint.logicalId;
    if (!requestId) return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway did not return a request ID" };
    if (status.status === "cancel_pending") return { kind: "cancel-pending", requestId };
    const statusTerminal = status.status === "failed" || status.status === "cancelled" || status.status === "expired" ? status.status : undefined;
    if (statusTerminal) {
      return {
        kind: "unavailable",
        code: "recovery_blocked",
        detail: `the Gateway reported terminal status ${statusTerminal} (resume_supported=${status.resumeSupported})`,
        terminal: true,
        terminalState: statusTerminal === "cancelled" ? "aborted" : "failed",
        status: statusTerminal,
      };
    }
    if (!status.resumeSupported) {
      return {
        kind: "unavailable",
        code: "recovery_blocked",
        detail: `the Gateway reports resume_supported=false for status ${status.status}`,
        ...(status.status === "succeeded" ? { terminal: true, terminalState: "failed" as const, status: status.status } : {}),
      };
    }
    if (status.status !== "succeeded" && status.status !== "uncertain" && status.status !== "recovering") {
      return { kind: "unavailable", code: "recovery_blocked", detail: `the Gateway reported status ${status.status}` };
    }
    let job: GatewayJobState;
    try {
      const result = await client.readJob(requestId, { ...(input.signal ? { signal: input.signal } : {}) });
      if (!result.value) return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway returned no job state" };
      job = result.value;
    } catch {
      if (input.signal?.aborted) return { kind: "cancelled" };
      return { kind: "unavailable", code: "recovery_blocked", detail: "the Gateway job state could not be read" };
    }
    if (input.signal?.aborted) return { kind: "cancelled" };
    if (!this.options.isProfileActive(input.profile)) return { kind: "cancelled" };
    if (job.status === "cancel_pending") return { kind: "cancel-pending", requestId };
    const jobTerminal = job.status === "failed" || job.status === "cancelled" || job.status === "expired" ? job.status : undefined;
    if (jobTerminal) {
      return {
        kind: "unavailable",
        code: "recovery_blocked",
        detail: `the Gateway job ended with status ${jobTerminal} (resume_supported=${job.resumeSupported})`,
        terminal: true,
        terminalState: jobTerminal === "cancelled" ? "aborted" : "failed",
        status: jobTerminal,
      };
    }
    if (!job.resumeSupported || (job.status !== "succeeded" && job.status !== "uncertain" && job.status !== "recovering" && job.status !== "running")) {
      return {
        kind: "unavailable",
        code: "recovery_blocked",
        detail: `safe replay is not available for job status ${job.status}`,
        ...(job.status === "succeeded" ? { terminal: true, terminalState: "failed" as const, status: job.status } : {}),
      };
    }
    const after = checkpoint.confirmedSequence ?? 0;
    const latestBranch = this.options.refreshBranch?.() ?? branch;
    const latestRestored = restorePendingRecovery({ branch: latestBranch, profile: input.profile, sessionId: input.checkpoint.sessionId });
    if (!latestRestored.checkpoint || latestRestored.checkpoint.stepId !== checkpoint.stepId) return { kind: "cancelled" };
    const eventCallIds = recoveryEventsToolCalls(job.events, after);
    const persisted = recoveryBranchToolCalls(latestBranch);
    const overlap = overlappingToolCalls(eventCallIds, persisted);
    if (overlap.length > 0) {
      return {
        kind: "unavailable",
        code: "tool_effect_uncertain",
        detail: "a tool call from the interrupted step is already present in the session branch; its effect is confirmed or uncertain and it will not run again",
      };
    }
    if (!this.options.isProfileActive(input.profile)) return { kind: "cancelled" };
    const directory = this.options.claimDirectory?.();
    if (!directory) {
      return {
        kind: "unavailable",
        code: "replay_claimed",
        detail: "a durable replay claim could not be established; safe replay could not be guaranteed and no tool will run again",
      };
    }
    const sessionId = this.options.session()?.sessionId ?? input.checkpoint.sessionId;
    const acquisition = acquireRecoveryClaim({
      directory,
      key: gatewayRecoveryClaimKey({
        origin: input.profile.origin,
        account: input.profile.account,
        sessionId,
        stepId: checkpoint.stepId,
        logicalId: requestId,
        idempotencyKey: checkpoint.idempotencyKey,
      }),
      stepId: checkpoint.stepId,
      logicalId: requestId,
      idempotencyKey: checkpoint.idempotencyKey,
      sessionId,
      ...(this.claimTtlMs !== undefined ? { ttlMs: this.claimTtlMs } : {}),
      now: Date.now(),
    });
    if (!acquisition.acquired) {
      return {
        kind: "unavailable",
        code: "replay_claimed",
        detail: acquisition.reason === "held"
          ? "another PI process already claimed the replay for this step; safe replay could not be guaranteed here and no tool will run again"
          : "the durable replay claim could not be written; safe replay could not be guaranteed and no tool will run again",
      };
    }
    this.releaseClaim();
    this.claim = { handle: acquisition.handle, stepId: checkpoint.stepId };
    if (!this.options.isProfileActive(input.profile)) {
      this.releaseClaim(checkpoint.stepId);
      return { kind: "cancelled" };
    }
    const plan: GatewayRecoveryReplayPlan = {
      stepId: checkpoint.stepId,
      idempotencyKey: checkpoint.idempotencyKey,
      ...(requestId ? { logicalId: requestId } : {}),
      jobId: requestId,
      after,
      route: { ...checkpoint.route },
    };
    this.prepared = {
      plan,
      origin: input.profile.origin,
      account: input.profile.account,
      credentialRef: gatewayRecoveryCredentialRef(input.profile.credential),
    };
    const current = this.pending.get(checkpoint.stepId);
    if (current && requestId && !current.logicalId) {
      this.pending.set(current.stepId, { ...current, logicalId: requestId, updatedAt: Date.now() });
    }
    return { kind: "replay", plan };
  }

  takeReplay(input: { profile: GatewayCatalogProfile; route: GatewayInferenceRouteRef }): GatewayRecoveryReplayPlan | undefined {
    const prepared = this.prepared;
    if (!prepared) return undefined;
    if (prepared.origin !== input.profile.origin || prepared.account !== input.profile.account
      || prepared.credentialRef !== gatewayRecoveryCredentialRef(input.profile.credential)) {
      this.prepared = undefined;
      return undefined;
    }
    if (prepared.plan.route.provider !== input.route.provider || prepared.plan.route.operation !== input.route.operation
      || prepared.plan.route.routeId !== input.route.routeId || prepared.plan.route.model !== input.route.model) {
      return undefined;
    }
    this.prepared = undefined;
    return prepared.plan;
  }

  async openReplay(input: { plan: GatewayRecoveryReplayPlan; profile: GatewayCatalogProfile; signal?: AbortSignal }): Promise<GatewayRecoveryStreamReconnect | undefined> {
    if (!this.options.isProfileActive(input.profile)) return undefined;
    let client: GatewayClient;
    try {
      client = this.options.clientFor(input.profile);
    } catch {
      return undefined;
    }
    let resumed: GatewayRecoveryResume;
    try {
      resumed = await resumeRecoveryJob(client, input.plan.jobId, input.plan.after, input.signal);
    } catch {
      return undefined;
    }
    if (resumed.kind !== "stream") return undefined;
    if (!this.options.isProfileActive(input.profile)) {
      void resumed.stream.cancel().catch(() => undefined);
      return undefined;
    }
    return {
      stream: resumed.stream,
      requestId: resumed.requestId,
      ...(input.plan.logicalId ? { logicalId: input.plan.logicalId } : {}),
      jobId: input.plan.jobId,
      status: "recovered",
    };
  }

  onReplaySettled(input: { plan: GatewayRecoveryReplayPlan; outcome: "completed" | "failed" | "aborted" }): void {
    const state = input.outcome === "completed" ? "completed" : input.outcome === "aborted" ? "aborted" : "failed";
    this.onTerminal({ stepId: input.plan.stepId, state });
  }

  discardPreparedReplay(): void {
    const armed = this.prepared !== undefined;
    this.prepared = undefined;
    if (armed) this.releaseClaim();
  }
}
