import { GatewayError, type GatewayClient } from "./client.js";
import { GATEWAY_PROVIDER_ID, type GatewayProvider, type GatewayRoute } from "./contract.js";

export interface GatewayCatalogProfile {
  readonly origin: string;
  readonly account: string;
  readonly credential: string;
}

/** PI chat model shape produced from a confirmed Gateway route. */
export interface GatewayCatalogModel {
  type?: "chat";
  id: string;
  name: string;
  api: string;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  thinkingLevelMap?: Readonly<Record<string, string | null>>;
  input: readonly ("text" | "image")[];
  compat?: { forceAdaptiveThinking: true };
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  /** Route metadata kept separately from the readable name and local identity. */
  route: GatewayRoute;
}

export interface GatewayExcludedRoute {
  route_id: string;
  provider: string;
  operation: string;
  model: string;
  reason: string;
}

export interface GatewayCatalogSnapshot {
  readonly profile: GatewayCatalogProfile;
  readonly revision: string;
  readonly fetchedAt: number;
  readonly providers: readonly GatewayProvider[];
  readonly routes: readonly GatewayRoute[];
  readonly models: readonly GatewayCatalogModel[];
  readonly excluded: readonly GatewayExcludedRoute[];
  readonly providersEtag?: string;
  readonly modelsEtag?: string;
}

/**
 * Explicit compatibility differences between the Gateway catalog and the PI model registry.
 * Only confirmed route fields are projected; anything PI cannot represent is recorded here
 * instead of being advertised as a capability or as a free price.
 */
export const GATEWAY_CATALOG_COMPATIBILITY = Object.freeze({
  chatOperations: Object.freeze(["responses", "messages", "chat-completions", "chat"]),
  excludedOperations: Object.freeze({
    agent: "Agent operation is not a chat model; selecting a model never starts an agent job.",
    image: "Image operation is not exposed as a chat model in the PI selector.",
  }),
  notProjected: Object.freeze({
    tools: "The PI model registry has no tools capability field; confirmed values stay in the route map and are not advertised.",
    streaming: "PI chat transport is streaming by contract; the confirmed flag is not projected as a model capability.",
    tiers: "The PI model registry has no pricing tiers; confirmed tiers stay in the route map and are not advertised as pricing.",
    cache_read: "The PI model registry has no cache capability field; confirmed values stay in the route map and are not advertised.",
    cache_write: "The PI model registry has no cache capability field; confirmed values stay in the route map and are not advertised.",
    limits: "Limits outside PI's inputLimits schema stay in the route map and are not advertised.",
    fast: "The PI chat selector has no fast mode; the confirmed flag stays in the route map for transport.",
    persistent: "The PI chat selector has no persistent reasoning mode; the confirmed flag stays in the route map for transport.",
    price: "The Gateway catalog carries no price. PI requires numeric cost fields, so zeros are placeholders; they are not a free price.",
    inference: "Gateway inference transport is delivered separately; selecting a model never sends a request, and sending before transport is available fails locally.",
  }),
  unconfirmed: "Fields absent from the Gateway route are not invented; only confirmed values are projected.",
});

const CHAT_OPERATION_API: Readonly<Record<string, string>> = Object.freeze({
  responses: "openai-responses",
  messages: "anthropic-messages",
  "chat-completions": "openai-completions",
  chat: "openai-completions",
});

const PI_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const PI_SUPPORTED_INPUTS = new Set(["text", "image"]);

export function gatewayRouteModelId(route: Pick<GatewayRoute, "provider" | "operation" | "route_id">): string {
  return `${encodeURIComponent(route.provider)}/${encodeURIComponent(route.operation)}/${encodeURIComponent(route.route_id)}`;
}

function frozenRoute(route: GatewayRoute): GatewayRoute {
  return Object.freeze({
    ...route,
    input: Object.freeze([...route.input]) as readonly string[],
    efforts: Object.freeze([...route.efforts]) as readonly string[],
    ...(route.tiers ? { tiers: Object.freeze([...route.tiers]) as readonly string[] } : {}),
    ...(route.limits ? { limits: Object.freeze({ ...route.limits }) } : {}),
  });
}

function operationExclusionReason(operation: string): string {
  if (operation === "agent") return GATEWAY_CATALOG_COMPATIBILITY.excludedOperations.agent;
  if (operation === "image" || operation.includes("image")) return GATEWAY_CATALOG_COMPATIBILITY.excludedOperations.image;
  return `Operation "${operation}" has no compatible PI chat transport.`;
}

export interface GatewayCatalogProjection {
  models: readonly GatewayCatalogModel[];
  excluded: readonly GatewayExcludedRoute[];
}

export function projectGatewayCatalog(routes: readonly GatewayRoute[], options: { origin: string }): GatewayCatalogProjection {
  const models: GatewayCatalogModel[] = [];
  const excluded: GatewayExcludedRoute[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    const exclude = (reason: string): void => {
      excluded.push({ route_id: route.route_id, provider: route.provider, operation: route.operation, model: route.model, reason });
    };
    const id = gatewayRouteModelId(route);
    if (seen.has(id)) throw new GatewayError(`Gateway catalog contains duplicate route identity "${id}".`, { code: "invalid_contract" });
    if (route.status !== undefined && route.status !== "available") {
      exclude(`Route status "${route.status}" is not available for selection.`);
      continue;
    }
    const api = CHAT_OPERATION_API[route.operation];
    if (!api) {
      exclude(operationExclusionReason(route.operation));
      continue;
    }
    const input = [...new Set(route.input.filter((modality) => PI_SUPPORTED_INPUTS.has(modality)))] as ("text" | "image")[];
    if (input.length === 0) {
      exclude(`No PI-supported input modality is confirmed (${route.input.join(", ") || "none"}).`);
      continue;
    }
    const confirmedEfforts = PI_EFFORT_LEVELS.filter((level) => route.efforts.includes(level));
    const reasoning = confirmedEfforts.length > 0;
    const thinkingLevelMap = reasoning
      ? { off: "off", ...Object.fromEntries(PI_EFFORT_LEVELS.map((level) => [level, confirmedEfforts.includes(level) ? level : null])) }
      : undefined;
    const baseName = route.name?.trim() || route.model;
    const name = route.variant ? `${baseName} (${route.variant})` : baseName;
    seen.add(id);
    models.push({
      type: "chat",
      id,
      name,
      api,
      provider: GATEWAY_PROVIDER_ID,
      baseUrl: options.origin,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(api === "anthropic-messages" && route.limits?.thinking_adaptive === true ? { compat: { forceAdaptiveThinking: true as const } } : {}),
      input,
      // PI requires numeric cost rates; the Gateway catalog has no price, so these stay placeholders, not "free".
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: route.context,
      maxTokens: route.max_output,
      route: frozenRoute(route),
    });
  }
  return { models, excluded };
}

function contractError(message: string, cause?: unknown): GatewayError {
  return new GatewayError(message, { code: "invalid_contract", cause });
}

function validateRouteScope(providers: readonly GatewayProvider[], routes: readonly GatewayRoute[]): void {
  const scope = new Map(providers.map((provider) => [provider.id, new Set(provider.operations)]));
  for (const route of routes) {
    if (!scope.get(route.provider)?.has(route.operation)) {
      throw contractError("Gateway model catalog contains an operation not authorized by /v1/providers.");
    }
  }
}

export interface GatewayCatalogDiscoveryOptions {
  client: GatewayClient;
  cached?: { revision: string; providers: readonly GatewayProvider[]; routes: readonly GatewayRoute[] };
  providersEtag?: string;
  modelsEtag?: string;
  signal?: AbortSignal;
}

export interface GatewayCatalogDiscovery {
  notModified: boolean;
  revision: string;
  providers: readonly GatewayProvider[];
  routes: readonly GatewayRoute[];
  providersEtag?: string;
  modelsEtag?: string;
}

export async function discoverGatewayCatalog(options: GatewayCatalogDiscoveryOptions): Promise<GatewayCatalogDiscovery> {
  const { client, cached, signal } = options;
  const conditionalProviders = cached && options.providersEtag ? options.providersEtag : undefined;
  const providersResult = await client.listProviders({ etag: conditionalProviders, signal });
  let providers: readonly GatewayProvider[];
  let providersRevision: string;
  let providersEtag: string | undefined;
  if (providersResult.notModified) {
    if (!cached) throw contractError("Gateway provider catalog answered 304 without a cached snapshot.");
    providers = cached.providers;
    providersRevision = cached.revision;
    providersEtag = providersResult.etag;
    client.applyAuthorizedProviders(providers);
  } else {
    providers = providersResult.value!;
    providersRevision = providersResult.revision!;
    providersEtag = providersResult.etag;
  }
  const conditionalModels = cached && options.modelsEtag ? options.modelsEtag : undefined;
  let modelsResult = await client.listModels({ etag: conditionalModels, signal });
  if (modelsResult.notModified) {
    if (!cached) throw contractError("Gateway model catalog answered 304 without a cached snapshot.");
    // Providers were revalidated separately; if they changed, do not reuse the old model snapshot without a full fetch.
    if (!providersResult.notModified) {
      modelsResult = await client.listModels({ signal });
    } else {
      if (providersRevision !== cached.revision) throw contractError("Gateway catalog generation mismatch between /v1/providers and /v1/models.");
      return { notModified: true, revision: cached.revision, providers: cached.providers, routes: cached.routes, providersEtag, modelsEtag: modelsResult.etag };
    }
  }
  const models = modelsResult.value!;
  const revision = models.revision;
  if (revision !== providersRevision) {
    const refreshed = await client.listProviders({ signal });
    if (refreshed.notModified) throw contractError("Gateway provider catalog changed without a new revision.");
    providers = refreshed.value!;
    providersRevision = refreshed.revision!;
    providersEtag = refreshed.etag;
    if (providersRevision !== revision) {
      throw contractError("Gateway catalog generation mismatch between /v1/providers and /v1/models.");
    }
    validateRouteScope(providers, models.items);
  }
  return { notModified: false, revision, providers, routes: models.items, providersEtag, modelsEtag: modelsResult.etag };
}

export interface GatewayCatalogOutcome {
  status: "updated" | "not-modified" | "stale";
  generation: number;
  revision?: string;
  snapshot?: GatewayCatalogSnapshot;
}

function etagKey(profile: GatewayCatalogProfile, endpoint: "providers" | "models"): string {
  return `${profile.origin}\0${profile.account}\0${endpoint}`;
}

/**
 * Owns the authorized catalog snapshot, private ETag cache and refresh generations for one
 * PI extension instance. Generations serialize refreshes and discard late results after logout
 * or profile switch.
 */
export class GatewayCatalogStore {
  private snapshot?: GatewayCatalogSnapshot;
  private generation = 0;
  private controller?: AbortController;
  private readonly etags = new Map<string, { etag: string; revision: string }>();
  private lastOutcome?: { status: "updated" | "not-modified"; revision: string; at: number };

  get current(): GatewayCatalogSnapshot | undefined {
    return this.snapshot;
  }

  get outcome(): { status: "updated" | "not-modified"; revision: string; at: number } | undefined {
    return this.lastOutcome;
  }

  get generationValue(): number {
    return this.generation;
  }

  models(): readonly GatewayCatalogModel[] {
    return this.snapshot?.models ?? [];
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  invalidate(options: { clearSnapshot?: boolean; account?: string; origin?: string } = {}): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
    if (options.clearSnapshot !== false) {
      this.snapshot = undefined;
      this.lastOutcome = undefined;
    }
    if (options.account) {
      for (const key of [...this.etags.keys()]) {
        if (key.includes(`\0${options.account}\0`) && (!options.origin || key.startsWith(`${options.origin}\0`))) this.etags.delete(key);
      }
    }
  }

  /**
   * Defensive invalidation for an authorization failure attributed to `profile`.
   * Private validators for that profile are always dropped, but the published snapshot is
   * cleared (and the active refresh invalidated) only when it belongs to that same profile,
   * so a late error from a previous identity never erases another person's catalog.
   */
  invalidateForProfile(profile: GatewayCatalogProfile): boolean {
    for (const key of [...this.etags.keys()]) {
      if (key.startsWith(`${profile.origin}\0${profile.account}\0`)) this.etags.delete(key);
    }
    const ownsSnapshot = !!this.snapshot
      && this.snapshot.profile.origin === profile.origin
      && this.snapshot.profile.account === profile.account;
    if (!ownsSnapshot) return false;
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
    this.snapshot = undefined;
    this.lastOutcome = undefined;
    return true;
  }

  commit(snapshot: GatewayCatalogSnapshot): void {
    this.snapshot = snapshot;
    if (snapshot.providersEtag) this.etags.set(etagKey(snapshot.profile, "providers"), { etag: snapshot.providersEtag, revision: snapshot.revision });
    if (snapshot.modelsEtag) this.etags.set(etagKey(snapshot.profile, "models"), { etag: snapshot.modelsEtag, revision: snapshot.revision });
    this.lastOutcome = { status: "updated", revision: snapshot.revision, at: snapshot.fetchedAt };
  }

  private etagFor(profile: GatewayCatalogProfile, endpoint: "providers" | "models", revision: string): string | undefined {
    const entry = this.etags.get(etagKey(profile, endpoint));
    return entry && entry.revision === revision ? entry.etag : undefined;
  }

  async discover(input: {
    client: GatewayClient;
    profile: GatewayCatalogProfile;
    signal: AbortSignal;
    isProfileActive: () => boolean;
    now?: () => number;
    onGeneration?: (generation: number) => void;
  }): Promise<GatewayCatalogOutcome> {
    const generation = ++this.generation;
    input.onGeneration?.(generation);
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const current = this.snapshot;
    const sameProfile = !!current && current.profile.origin === input.profile.origin && current.profile.account === input.profile.account;
    const cached = sameProfile && current
      ? { revision: current.revision, providers: current.providers, routes: current.routes }
      : undefined;
    let discovery: GatewayCatalogDiscovery;
    try {
      discovery = await discoverGatewayCatalog({
        client: input.client,
        cached,
        providersEtag: sameProfile && current ? this.etagFor(input.profile, "providers", current.revision) : undefined,
        modelsEtag: sameProfile && current ? this.etagFor(input.profile, "models", current.revision) : undefined,
        signal,
      });
      if (discovery.notModified && !sameProfile) {
        discovery = await discoverGatewayCatalog({ client: input.client, signal });
      }
    } catch (error) {
      if (error instanceof GatewayError && error.code === "cancelled") {
        return { status: "stale", generation };
      }
      throw error;
    }
    if (!this.isCurrent(generation) || signal.aborted || !input.isProfileActive()) {
      return { status: "stale", generation };
    }
    if (discovery.notModified) {
      if (!this.snapshot) return { status: "stale", generation };
      this.lastOutcome = { status: "not-modified", revision: discovery.revision, at: (input.now ?? Date.now)() };
      return { status: "not-modified", generation, revision: discovery.revision };
    }
    const projection = projectGatewayCatalog(discovery.routes, { origin: input.profile.origin });
    const snapshot: GatewayCatalogSnapshot = Object.freeze({
      profile: input.profile,
      revision: discovery.revision,
      fetchedAt: (input.now ?? Date.now)(),
      providers: discovery.providers,
      routes: discovery.routes,
      models: projection.models,
      excluded: projection.excluded,
      providersEtag: discovery.providersEtag,
      modelsEtag: discovery.modelsEtag,
    });
    return { status: "updated", generation, revision: discovery.revision, snapshot };
  }
}
