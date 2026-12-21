import { GATEWAY_ENV_URL, GATEWAY_PROVIDER_ID } from "./contract.js";
import type { GatewayInferenceDiagnostic } from "./inference-state.js";
import { gatewayPolicyActive } from "./delegation.js";
import { gatewayCorporateProfileActive, gatewayCorporateProfileRepairGuidance, readGatewayCorporateProfile } from "./corporate-profile.js";

const VIRTUAL_MODEL_API = "pi-virtual";
const ALTERNATIVE_PLAN_SYMBOL = Symbol.for("pi.gateway.alternativePlans");
const ALTERNATIVE_PLAN_CAPACITY = 64;

export interface GatewayFallbackMessage {
  readonly provider?: unknown;
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
  readonly diagnostics?: unknown;
}

export type GatewayFallbackDecision = "alternative" | "terminal" | "none";

export interface GatewayFallbackStep {
  readonly provider: string;
  readonly model: string;
  readonly level: "inherit";
}

export interface GatewayRegistryModel {
  readonly id?: unknown;
  readonly provider?: unknown;
  readonly api?: unknown;
  readonly name?: unknown;
  readonly model?: unknown;
  readonly contextWindow?: unknown;
  readonly maxTokens?: unknown;
}

export interface GatewayRegistryLike {
  getAll?(): readonly GatewayRegistryModel[];
  find?(provider: string, modelId: string): unknown;
  hasConfiguredAuth?(model: unknown): boolean;
  refresh?(options?: { allowNetwork?: boolean; force?: boolean; providers?: readonly string[]; signal?: AbortSignal }): Promise<unknown>;
}

function gatewayDiagnostic(message: GatewayFallbackMessage): GatewayInferenceDiagnostic | undefined {
  if (!Array.isArray(message.diagnostics)) return undefined;
  for (let index = message.diagnostics.length - 1; index >= 0; index -= 1) {
    const entry = message.diagnostics[index] as { type?: unknown; details?: unknown } | undefined;
    if (entry?.type === "gateway_inference_error" && entry.details && typeof entry.details === "object") {
      return entry.details as GatewayInferenceDiagnostic;
    }
  }
  return undefined;
}

/**
 * Decides whether a failed Gateway attempt may move to another authorized Gateway route.
 * Only a pre-accept dependency failure is a safe alternative: any rejection, budget or
 * capacity refusal, cancellation, uncertain acceptance, or post-content failure is terminal.
 */
export function classifyGatewayFallback(message: GatewayFallbackMessage | undefined): GatewayFallbackDecision {
  if (!message) return "none";
  const diagnostic = gatewayDiagnostic(message);
  if (!diagnostic) return message.provider === GATEWAY_PROVIDER_ID ? "terminal" : "none";
  if (diagnostic.code === "unavailable" && diagnostic.phase === "pre-stream" && diagnostic.ambiguous !== true) {
    return "alternative";
  }
  return "terminal";
}

/** Operator-configured Gateway destination: the corporate profile or the explicit PI_GATEWAY_URL override. */
export function gatewayModeConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const value = env[GATEWAY_ENV_URL];
  if (typeof value === "string" && value.trim().length > 0) return true;
  return gatewayCorporateProfileActive();
}

/** Physical Gateway catalog routes published in the model registry, never virtual entries. */
export function gatewayAuthorizedModels(registry: GatewayRegistryLike | undefined): readonly GatewayRegistryModel[] {
  if (!registry || typeof registry.getAll !== "function") return [];
  let models: readonly GatewayRegistryModel[];
  try {
    models = registry.getAll();
  } catch {
    return [];
  }
  const authorized: GatewayRegistryModel[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    if (!model || model.provider !== GATEWAY_PROVIDER_ID) continue;
    if (model.api === VIRTUAL_MODEL_API) continue;
    if (typeof model.id !== "string" || !model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    authorized.push(model);
  }
  return authorized;
}

function gatewayCredentialReady(registry: GatewayRegistryLike, models: readonly GatewayRegistryModel[]): boolean {
  if (typeof registry.hasConfiguredAuth !== "function") return false;
  for (const model of models) {
    try {
      if (registry.hasConfiguredAuth(model)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Gateway access governs fallback while the corporate origin is configured, the session carries a
 * durable Gateway policy, or the registry publishes authorized Gateway routes. A session Gateway
 * policy keeps access fail-closed while the catalog or credential is temporarily unavailable.
 */
export function gatewayAccessActive(
  registry: GatewayRegistryLike | undefined,
  env: Record<string, string | undefined> = process.env,
  policy = false,
): boolean {
  if (policy || gatewayModeConfigured(env)) return true;
  if (!registry) return false;
  const models = gatewayAuthorizedModels(registry);
  return models.length > 0 && gatewayCredentialReady(registry, models);
}

export interface GatewayPolicyContextLike {
  sessionManager?: { getSessionId?(): string; getHeader?(): { parentSession?: unknown } | null | undefined };
}

/** Durable Gateway policy of the requesting session, inherited from a validated ancestor session. */
export function gatewayPolicyForContext(ctx: unknown): boolean {
  try {
    const sessionManager = (ctx as GatewayPolicyContextLike | undefined)?.sessionManager;
    const sessionId = sessionManager?.getSessionId?.();
    const header = sessionManager?.getHeader?.();
    const parentSession = typeof header?.parentSession === "string" ? header.parentSession : undefined;
    return gatewayPolicyActive(sessionId, parentSession);
  } catch {
    return false;
  }
}

export function gatewayFallbackChain(registry: GatewayRegistryLike | undefined): readonly GatewayFallbackStep[] {
  return gatewayAuthorizedModels(registry).map((model) => ({
    provider: GATEWAY_PROVIDER_ID,
    model: String(model.id),
    level: "inherit" as const,
  }));
}

function alternativePlans(): Map<string, readonly string[]> {
  const holder = globalThis as unknown as Record<symbol, Map<string, readonly string[]> | undefined>;
  const existing = holder[ALTERNATIVE_PLAN_SYMBOL];
  if (existing) return existing;
  const plans = new Map<string, readonly string[]>();
  holder[ALTERNATIVE_PLAN_SYMBOL] = plans;
  return plans;
}

/** Records the pre-authorized alternatives of a fallback chain for one session request. */
export function recordGatewayAlternativePlan(sessionId: unknown, models: readonly string[]): void {
  if (typeof sessionId !== "string" || !sessionId) return;
  const plans = alternativePlans();
  const valid = models.filter((model) => typeof model === "string" && model.length > 0);
  plans.delete(sessionId);
  if (valid.length === 0) return;
  plans.set(sessionId, valid);
  while (plans.size > ALTERNATIVE_PLAN_CAPACITY) {
    const oldest = plans.keys().next();
    if (oldest.done) break;
    plans.delete(oldest.value);
  }
}

export function gatewayAlternativePlan(sessionId: unknown): readonly string[] | undefined {
  if (typeof sessionId !== "string" || !sessionId) return undefined;
  return alternativePlans().get(sessionId);
}

export async function refreshGatewayCatalog(registry: GatewayRegistryLike | undefined, signal?: AbortSignal): Promise<void> {
  if (!registry || typeof registry.refresh !== "function") return;
  try {
    await registry.refresh({ providers: [GATEWAY_PROVIDER_ID], allowNetwork: true, force: true, signal });
  } catch {
    // The caller reports the missing authorized route after the attempt.
  }
}

export function gatewayAccessBlockedMessage(detail: string): string {
  const suffix = detail ? ` ${detail}` : "";
  const repair = readGatewayCorporateProfile().status === "invalid" ? ` ${gatewayCorporateProfileRepairGuidance()}` : "";
  return `Gateway access is configured but no authorized Gateway route is available.${suffix} Direct providers stay unused while Gateway access applies; run /gateway login or /gateway refresh, then retry.${repair}`;
}
