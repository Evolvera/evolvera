export const GATEWAY_INFERENCE_API_BY_OPERATION: Readonly<Record<string, string>> = Object.freeze({
  responses: "openai-responses",
  messages: "anthropic-messages",
  "chat-completions": "openai-completions",
  chat: "openai-completions",
});

export const GATEWAY_INTERNAL_API_KEY = "gateway-device-credential";

export interface GatewayInferenceLimits {
  readonly maxEventBytes: number;
  readonly maxResponseBytes: number;
  readonly maxErrorBodyBytes: number;
  readonly maxEvents: number;
}

export const GATEWAY_INFERENCE_LIMITS: GatewayInferenceLimits = Object.freeze({
  maxEventBytes: 1024 * 1024,
  maxResponseBytes: 16 * 1024 * 1024,
  maxErrorBodyBytes: 64 * 1024,
  maxEvents: 100_000,
});

export interface GatewayInferenceRouteRef {
  readonly provider: string;
  readonly operation: string;
  readonly routeId: string;
  readonly model: string;
}

export interface GatewayInferenceUsageInfo {
  readonly reported: boolean;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheWrite1h?: number;
  readonly reasoning?: number;
  readonly totalTokens?: number;
}

export interface GatewayInferenceRecoveryInfo {
  readonly retryable: boolean;
  readonly automatic: boolean;
  readonly decision: GatewayInferenceRecoveryDecision;
  readonly reason: string;
}

export type GatewayInferenceRecoveryDecision =
  | "manual-retry"
  | "no-retry"
  | "reauthenticate"
  | "review-access"
  | "review-budget"
  | "inspect-by-idempotency-key"
  | "none";

export interface GatewayInferenceDiagnostic {
  readonly phase: "local" | "pre-stream" | "stream" | "incomplete" | "cancelled";
  readonly code: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly logicalId?: string;
  readonly cursor?: string;
  readonly idempotencyKey?: string;
  readonly nativeCode?: string;
  readonly nativeMessage?: string;
  readonly bindingRule?: string;
  readonly nextRelease?: string;
  readonly retryAfter?: string;
  readonly retryable?: boolean;
  readonly ambiguous?: boolean;
  readonly recovery: GatewayInferenceRecoveryInfo;
  readonly usage?: GatewayInferenceUsageInfo;
}

export interface GatewayInferenceRecord {
  readonly id: string;
  readonly stepId: string;
  readonly requestId: string;
  readonly logicalId?: string;
  readonly idempotencyKey: string;
  readonly route: GatewayInferenceRouteRef;
  readonly account?: string;
  readonly sessionId?: string;
  readonly parentSessionId?: string;
  readonly delegated?: boolean;
  readonly cursor?: string;
  readonly responseId?: string;
  readonly eventCount: number;
  readonly mode: "stream" | "json" | "local";
  readonly status: "registered" | "streaming" | "completed" | "error" | "aborted";
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly usage: GatewayInferenceUsageInfo;
  readonly diagnostic?: GatewayInferenceDiagnostic;
}

export const GATEWAY_INFERENCE_UNREPORTED_USAGE: GatewayInferenceUsageInfo = Object.freeze({ reported: false });

export interface GatewayInferenceRegisterInput {
  readonly id: string;
  readonly requestId: string;
  readonly idempotencyKey?: string;
  readonly route: GatewayInferenceRouteRef;
  readonly account?: string;
  readonly sessionId?: string;
  readonly parentSessionId?: string;
  readonly delegated?: boolean;
  readonly mode: "stream" | "json" | "local";
}

export interface GatewayInferencePatch {
  readonly requestId?: string;
  readonly logicalId?: string;
  readonly cursor?: string;
  readonly idempotencyKey?: string;
  readonly responseId?: string;
  readonly eventCount?: number;
  readonly mode?: "stream" | "json" | "local";
  readonly status?: GatewayInferenceRecord["status"];
  readonly usage?: GatewayInferenceUsageInfo;
  readonly diagnostic?: GatewayInferenceDiagnostic;
}

const DEFAULT_LEDGER_CAPACITY = 64;

function copyUsage(usage: GatewayInferenceUsageInfo): GatewayInferenceUsageInfo {
  return usage.reported ? { ...usage } : GATEWAY_INFERENCE_UNREPORTED_USAGE;
}

function copyRecord(record: GatewayInferenceRecord): GatewayInferenceRecord {
  return {
    ...record,
    route: { ...record.route },
    usage: copyUsage(record.usage),
    ...(record.diagnostic
      ? { diagnostic: { ...record.diagnostic, recovery: { ...record.diagnostic.recovery }, ...(record.diagnostic.usage ? { usage: copyUsage(record.diagnostic.usage) } : {}) } }
      : {}),
  };
}

export class GatewayInferenceLedger {
  private readonly entries = new Map<string, GatewayInferenceRecord>();
  private readonly listeners = new Set<(record: GatewayInferenceRecord) => void>();

  constructor(private readonly capacity = DEFAULT_LEDGER_CAPACITY) {}

  register(input: GatewayInferenceRegisterInput): GatewayInferenceRecord {
    const now = Date.now();
    const record: GatewayInferenceRecord = {
      id: input.id,
      stepId: input.id,
      requestId: input.requestId,
      idempotencyKey: input.idempotencyKey ?? "",
      route: { ...input.route },
      ...(input.account ? { account: input.account } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.delegated ? { delegated: true } : {}),
      eventCount: 0,
      mode: input.mode,
      status: "registered",
      startedAt: now,
      updatedAt: now,
      usage: GATEWAY_INFERENCE_UNREPORTED_USAGE,
    };
    this.entries.set(record.id, record);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    const snapshot = copyRecord(record);
    this.emit(snapshot);
    return snapshot;
  }

  update(id: string, patch: GatewayInferencePatch): GatewayInferenceRecord | undefined {
    const current = this.entries.get(id);
    if (!current) return undefined;
    const next: GatewayInferenceRecord = {
      ...current,
      ...(patch.requestId !== undefined ? { requestId: patch.requestId } : {}),
      ...(patch.logicalId !== undefined ? { logicalId: patch.logicalId } : {}),
      ...(patch.idempotencyKey !== undefined ? { idempotencyKey: patch.idempotencyKey } : {}),
      ...(patch.cursor !== undefined ? { cursor: patch.cursor } : {}),
      ...(patch.responseId !== undefined ? { responseId: patch.responseId } : {}),
      ...(patch.eventCount !== undefined ? { eventCount: patch.eventCount } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.usage !== undefined ? { usage: patch.usage } : {}),
      ...(patch.diagnostic !== undefined ? { diagnostic: patch.diagnostic } : {}),
      updatedAt: Date.now(),
    };
    this.entries.set(id, next);
    const snapshot = copyRecord(next);
    this.emit(snapshot);
    return snapshot;
  }

  get(id: string): GatewayInferenceRecord | undefined {
    const record = this.entries.get(id);
    return record ? copyRecord(record) : undefined;
  }

  latest(): GatewayInferenceRecord | undefined {
    let last: GatewayInferenceRecord | undefined;
    for (const record of this.entries.values()) last = record;
    return last ? copyRecord(last) : undefined;
  }

  findByKey(idempotencyKey: string): GatewayInferenceRecord | undefined {
    let match: GatewayInferenceRecord | undefined;
    for (const record of this.entries.values()) {
      if (record.idempotencyKey === idempotencyKey) match = record;
    }
    return match ? copyRecord(match) : undefined;
  }

  findByLogicalId(logicalId: string): GatewayInferenceRecord | undefined {
    let match: GatewayInferenceRecord | undefined;
    for (const record of this.entries.values()) {
      if (record.logicalId === logicalId) match = record;
    }
    return match ? copyRecord(match) : undefined;
  }

  records(): readonly GatewayInferenceRecord[] {
    return [...this.entries.values()].map(copyRecord);
  }

  onChange(listener: (record: GatewayInferenceRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(record: GatewayInferenceRecord): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(record);
      } catch {
        // A consumer listener cannot break the inference transport.
      }
    }
  }
}

export function createGatewayInferenceLedger(capacity?: number): GatewayInferenceLedger {
  return new GatewayInferenceLedger(capacity);
}

export function mergeReportedUsage(current: GatewayInferenceUsageInfo, patch: Partial<GatewayInferenceUsageInfo>): GatewayInferenceUsageInfo {
  const next: Record<string, unknown> = { ...current, ...patch };
  let reported = current.reported;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens"]) {
    const value = next[key];
    if (typeof value === "number" && Number.isFinite(value)) reported = true;
    else if (value !== undefined) delete next[key];
  }
  next.reported = reported;
  if (reported && typeof next.totalTokens !== "number") {
    next.totalTokens = (next.input ?? 0) + (next.output ?? 0) + (next.cacheRead ?? 0) + (next.cacheWrite ?? 0);
  }
  return reported ? next as unknown as GatewayInferenceUsageInfo : current;
}
