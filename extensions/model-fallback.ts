import { randomUUID } from "node:crypto";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolveDeepFastChain } from "./deep-fast";
import {
  classifyGatewayFallback, gatewayAccessActive, gatewayAccessBlockedMessage, gatewayFallbackChain,
  gatewayPolicyForContext, recordGatewayAlternativePlan, refreshGatewayCatalog,
} from "./gateway/access";

type Level = "inherit" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type Step = { provider: string; model: string; level: Level };
type ChainState = { step: number; runId: string };
type FallbackChain = readonly Step[];

// Current chain primaries share limits and input modalities in the configured physical registry.
const PRIMARY_MODEL_METADATA: Record<string, { name: string; contextWindow: number; maxTokens: number; input: string[] }> = {
  "gpt-6-luna": { name: "GPT-6 Luna", contextWindow: 271_000, maxTokens: 128_000, input: ["text", "image"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", contextWindow: 271_000, maxTokens: 128_000, input: ["text", "image"] },
  "gpt-6.2-sol": { name: "GPT-6.2 Sol", contextWindow: 271_000, maxTokens: 128_000, input: ["text", "image"] },
  "deepseek-v4.1-flash-1214": { name: "DeepSeek V4.1 Flash 1214", contextWindow: 320_000, maxTokens: 131_072, input: ["text", "image"] },
  "deepseek/deepseek-v4.1-flash-ultrafast": { name: "DeepSeek V4.1 Flash UltraFast", contextWindow: 1_000_000, maxTokens: 65_536, input: ["text", "image"] },
};

// Extensions that gate behaviour on the provider/model (codex-fast-mode gates its service tier)
// cannot read through a virtual selection: they only see provider "fallback". Publishing the
// physical model the router picked keeps that gating correct. The channel name is duplicated in
// codex-fast-mode.ts instead of imported, so each extension still loads on its own.
export const ROUTED_MODEL_EVENT = "model-fallback:routed";
export type RoutedModel = { provider: string; modelId: string };

let lastKnownGoodRegistry: ModelRegistry | undefined;

export const FALLBACK_CHAINS: Readonly<Record<string, FallbackChain>> = {
  child: [
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "inherit" },
    { provider: "openai", model: "gpt-6.1-terra", level: "inherit" },
  ],
  builder: [
    { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
    { provider: "openai-codex", model: "gpt-6-luna", level: "inherit" },
    { provider: "openai", model: "gpt-6-luna", level: "inherit" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
    { provider: "anthropic", model: "claude-haiku-5-5", level: "inherit" },
  ],
  heavy: [
    { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "xhigh" },
    { provider: "openai-codex", model: "gpt-6.1-terra", level: "inherit" },
    { provider: "openai", model: "gpt-6.1-terra", level: "inherit" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "xhigh" },
    { provider: "anthropic", model: "claude-haiku-5-5", level: "xhigh" },
  ],
  sol: [
    { provider: "openai-codex", model: "gpt-6.2-sol", level: "inherit" },
    { provider: "openai", model: "gpt-6.2-sol", level: "inherit" },
    { provider: "anthropic", model: "claude-opus-5-5", level: "inherit" },
  ],
  terra: [
    { provider: "openai-codex", model: "gpt-6.1-terra", level: "inherit" },
    { provider: "openai", model: "gpt-6.1-terra", level: "inherit" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
    { provider: "anthropic", model: "claude-sonnet-5-5", level: "inherit" },
  ],
  luna: [
    { provider: "openai-codex", model: "gpt-6-luna", level: "inherit" },
    { provider: "openai", model: "gpt-6-luna", level: "inherit" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
    { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
  ],
  conductor: [
    { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
    { provider: "openai-codex", model: "gpt-6.2-sol", level: "inherit" },
    { provider: "openai", model: "gpt-6.2-sol", level: "inherit" },
  ],
};

const QUOTA_ERROR = /insufficient[_ ]quota|quota exceeded|out of budget|billing|monthly usage limit|subscription[_ ]sharing[_ ]usage[_ ]limit|(?:go|free)usagelimiterror|usage limit/i;
const CONTEXT_OVERFLOW = /context (?:window )?(?:overflow|too large|exceeded)|maximum context length|prompt is too long/i;
const RETRYABLE_ERROR = /(?:\b429\b|\b5\d\d\b|overload|rate.?limit|timeout|timed out|temporar|connection reset|network|stream.{0,20}(?:closed|drop|fail)|service unavailable|internal server error)/i;
// A credential the provider rejects is terminal for that step, not for the chain: the whole point of
// a fallback chain is to keep the work moving on a provider that still has quota. Without this, an
// exhausted ChatGPT plan surfaces as "Invalid or missing API key" and kills the run on step one.
const AUTH_ERROR = /invalid[_ ]?(?:or[_ ]missing[_ ])?api[_ ]?key|invalid_api_key|authentication[_ ]error|unauthorized|\b401\b|invalid_grant|token (?:expired|invalid|revoked)|not authenticated|missing credentials|no api key|insufficient permissions/i;

export function classifyFallbackError(message: { stopReason?: string; errorMessage?: string; provider?: string; diagnostics?: unknown } | undefined): "fallback" | "none" {
  if (!message || message.stopReason !== "error" || !message.errorMessage) return "none";
  const gateway = classifyGatewayFallback(message);
  if (gateway === "terminal") return "none";
  if (gateway === "alternative") return "fallback";
  if (/abort|cancel/i.test(message.errorMessage) || CONTEXT_OVERFLOW.test(message.errorMessage)) return "none";
  return QUOTA_ERROR.test(message.errorMessage) || RETRYABLE_ERROR.test(message.errorMessage) || AUTH_ERROR.test(message.errorMessage)
    ? "fallback"
    : "none";
}

function effectiveFallbackChain(
  chainId: string,
  configuredChain: FallbackChain,
  registry: ModelRegistry | undefined,
  policy: boolean,
): FallbackChain {
  if (gatewayAccessActive(registry as never, process.env, policy)) return gatewayFallbackChain(registry as never) as unknown as FallbackChain;
  return resolveDeepFastChain(chainId, configuredChain, registry);
}

export function nextFallbackStep(chain: FallbackChain, step: number): number {
  return Math.min(Math.max(step, 0) + 1, chain.length - 1);
}

export function decideFallbackRoute(
  chain: FallbackChain,
  request: { reason: string; thinkingLevel: string; state?: ChainState; failed?: { model: { provider: string; id: string }; message: { stopReason?: string; errorMessage?: string } }; previous?: { model: { provider: string; id: string } } },
  runId: string,
): { step: number; runId: string } {
  if (request.reason === "user") return { step: Math.min(Math.max(request.state?.step ?? 0, 0), chain.length - 1), runId: request.state?.runId ?? runId };
  const prior = request.state?.step ?? 0;
  if (request.reason === "retry" && request.failed && classifyFallbackError(request.failed.message) === "fallback") {
    return { step: nextFallbackStep(chain, prior), runId: request.state?.runId ?? runId };
  }
  return { step: Math.min(Math.max(prior, 0), chain.length - 1), runId: request.state?.runId ?? runId };
}

function lastUserId(messages: readonly any[]): string {
  const user = [...messages].reverse().find((message) => message?.role === "user");
  return typeof user?.id === "string" ? user.id : "unknown-run";
}

function entryState(entries: readonly any[], chainId: string): ChainState | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const data = entry?.data;
    if (entry?.customType === VIRTUAL_MODEL_STATE_ENTRY && data?.provider === "fallback" && data?.modelId === chainId) {
      const state = data.state;
      if (Number.isInteger(state?.step) && typeof state?.runId === "string") return state;
    }
  }
}

function isAssistantEntry(entry: any): any | undefined {
  const message = entry?.message;
  return entry?.type === "message" && message?.role === "assistant" ? message : undefined;
}

export default function modelFallbackExtension(pi: ExtensionAPI): void {
  pi.on("model_select", (event) => {
    if (event.model.provider !== "fallback" || !FALLBACK_CHAINS[event.model.id]) return;
    pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, {
      provider: "fallback",
      modelId: event.model.id,
      state: { step: 0, runId: randomUUID() },
    });
  });

  const registerRouters = () => {
    for (const [id, configuredChain] of Object.entries(FALLBACK_CHAINS)) {
      pi.registerVirtualModel<ChainState>({
        provider: "fallback",
        id,
        ...PRIMARY_MODEL_METADATA[configuredChain[0].model],
        ...(id === "child" ? { name: "Child · Flash 1214 → Terra", contextWindow: 271_000, maxTokens: 128_000 } : {}),
        thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        route(request, ctx) {
          let registry: ModelRegistry | undefined;
          try {
            registry = ctx.modelRegistry;
            lastKnownGoodRegistry = registry;
          } catch {
            registry = lastKnownGoodRegistry;
          }
          if (!registry) throw new Error(`Fallback chain '${id}' cannot route: model registry is unavailable`);
          const runId = request.reason === "user" ? randomUUID() : request.state?.runId ?? lastUserId(request.messages);
          const choose = (
            chain: FallbackChain,
            gateway: boolean,
          ): { state: ChainState; chosen?: { step: Step; model: NonNullable<ReturnType<typeof registry.find>>; index: number }; unavailable: string[] } => {
            const state = chain.length > 0 ? decideFallbackRoute(chain, request, runId) : { step: 0, runId };
            const unavailable: string[] = [];
            for (let index = state.step; index < chain.length; index++) {
              const step = chain[index];
              const model = registry.find(step.provider, step.model);
              if (!model) {
                unavailable.push(gateway
                  ? `${step.provider}/${step.model}: absent from the authorized Gateway catalog`
                  : `${step.provider}/${step.model}: model is not in the registry`);
                continue;
              }
              if (!registry.hasConfiguredAuth(model)) {
                unavailable.push(gateway
                  ? `${step.provider}/${step.model}: Gateway authorization is not ready`
                  : `${step.provider}/${step.model}: provider has no configured credentials`);
                continue;
              }
              return { state, chosen: { step, model, index }, unavailable };
            }
            return { state, chosen: undefined, unavailable };
          };
          const publish = (
            state: ChainState,
            chosen: { step: Step; model: NonNullable<ReturnType<typeof registry.find>>; index: number },
            chain: FallbackChain,
            gateway: boolean,
          ) => {
            const { step, model, index } = chosen;
            if (gateway) {
              let sessionId: unknown;
              try { sessionId = ctx.sessionManager?.getSessionId?.(); } catch { sessionId = undefined; }
              recordGatewayAlternativePlan(sessionId, chain.slice(index + 1).map((entry) => entry.model));
            }
            const routedState = { ...state, step: index };
            // Routing runs before every request, so listeners hold the model serving the current one.
            // Only provider and model id travel: no message, session or account data.
            const routed: RoutedModel = { provider: model.provider, modelId: model.id };
            try { pi.events?.emit?.(ROUTED_MODEL_EVENT, routed); } catch { /* routing remains valid without the optional bridge event */ }
            const desiredLevel = step.level === "inherit" ? request.thinkingLevel : step.level;
            return { model, thinkingLevel: clampThinkingLevel(model, desiredLevel as any), state: routedState };
          };
          if (gatewayAccessActive(registry as never, process.env, gatewayPolicyForContext(ctx))) {
            const blocked = (unavailable: string[]) => new Error(gatewayAccessBlockedMessage(
              unavailable.length
                ? `Fallback chain '${id}' has no eligible Gateway route: ${unavailable.join("; ")}.`
                : `Fallback chain '${id}' has no eligible Gateway route in the authorized Gateway catalog.`,
            ));
            const gatewayChain = gatewayFallbackChain(registry as never) as unknown as FallbackChain;
            const immediate = choose(gatewayChain, true);
            if (immediate.chosen) return publish(immediate.state, immediate.chosen, gatewayChain, true);
            if (typeof registry.refresh !== "function") throw blocked(immediate.unavailable);
            return refreshGatewayCatalog(registry as never, request.signal).then(() => {
              const refreshedChain = gatewayFallbackChain(registry as never) as unknown as FallbackChain;
              const refreshed = choose(refreshedChain, true);
              if (!refreshed.chosen) throw blocked(refreshed.unavailable);
              return publish(refreshed.state, refreshed.chosen, refreshedChain, true);
            });
          }
          // Speed mode may serve a different chain for this id; the configured one is the default.
          const chain = resolveDeepFastChain(id, configuredChain, registry);
          const outcome = choose(chain, false);
          if (!outcome.chosen) throw new Error(`Fallback chain '${id}' has no eligible step: ${outcome.unavailable.join("; ")}`);
          return publish(outcome.state, outcome.chosen, chain, false);
        },
      });
    }
  };
  registerRouters();
  pi.on("session_start", () => registerRouters());

  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome === "aborted" || !ctx.model || ctx.model.provider !== "fallback") return;
    const chainId = ctx.model.id;
    const configuredChain = FALLBACK_CHAINS[chainId];
    if (!configuredChain) return;
    // Advancement must index the chain that actually served the request, so resolve it exactly as
    // route() does, with the same registry.
    let settleRegistry: ModelRegistry | undefined;
    try { settleRegistry = ctx.modelRegistry; } catch { settleRegistry = lastKnownGoodRegistry; }
    const chain = effectiveFallbackChain(chainId, configuredChain, settleRegistry, gatewayPolicyForContext(ctx));

    let branch: any[];
    try {
      branch = ctx.sessionManager.getBranch();
    } catch {
      return;
    }
    const state = entryState(branch, chainId);
    if (!state || state.step >= chain.length - 1) return;
    const lastAssistant = branch.map(isAssistantEntry).filter(Boolean).at(-1);
    const activeStep = chain[state.step];
    if (event.outcome !== "error" || lastAssistant?.provider !== activeStep.provider || lastAssistant?.model !== activeStep.model) return;
    if (classifyFallbackError(lastAssistant) !== "fallback") return;

    const count = branch.filter((entry) => {
      const data = entry?.data;
      return entry?.customType === "fallback.advance" && data?.chainId === chainId && data?.runId === state.runId && data?.fromStep === state.step;
    }).length;
    if (count > 0) return;

    const advanced = { step: nextFallbackStep(chain, state.step), runId: state.runId };
    try {
      pi.appendEntry("fallback.advance", { chainId, runId: state.runId, fromStep: state.step });
      pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, { provider: "fallback", modelId: chainId, state: advanced });
    } catch {
      return;
    }
    return { continue: true };
  });
}
