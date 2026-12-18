import { GatewayError, type GatewayClient } from "./client.js";
import type { GatewayCatalogModel, GatewayCatalogProfile, GatewayCatalogStore } from "./catalog.js";
import { GATEWAY_PROVIDER_ID } from "./contract.js";

export interface GatewayProviderHost {
  readonly catalog: GatewayCatalogStore;
  activeProfile(): Promise<GatewayCatalogProfile | undefined>;
  isProfileActive(profile: GatewayCatalogProfile): boolean;
  clientFor(profile: GatewayCatalogProfile): GatewayClient;
  onUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  onForbidden(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
}

interface RefreshCredentialLike {
  type?: string;
  key?: string;
  env?: Record<string, string>;
}

export interface RefreshModelsContextLike {
  credential?: RefreshCredentialLike;
  allowNetwork: boolean;
  force?: boolean;
  signal: AbortSignal;
  publish(publication: { persist?: unknown; update?: () => void }): Promise<boolean>;
}

export interface GatewayProvider {
  id: string;
  name: string;
  auth: {
    apiKey: {
      name: string;
      check(): Promise<{ type: "api_key"; source: string } | undefined>;
      resolve(): Promise<{ auth: { apiKey: string; baseUrl: string }; env: Record<string, string>; source: string } | undefined>;
    };
  };
  getModels(): readonly GatewayCatalogModel[];
  getAllModels(): readonly GatewayCatalogModel[];
  refreshModels(context: RefreshModelsContextLike): Promise<void>;
  stream(model: GatewayCatalogModel, context: unknown, options?: unknown): unknown;
  streamSimple(model: GatewayCatalogModel, context: unknown, options?: unknown): unknown;
}

function createAssistantErrorStream(model: Partial<GatewayCatalogModel>, message: string) {
  const queue: unknown[] = [];
  const waiting: Array<(value: { value: unknown; done: boolean }) => void> = [];
  let done = false;
  let resolveResult: (value: unknown) => void = () => undefined;
  const resultPromise = new Promise((resolve) => { resolveResult = resolve; });
  const deliver = (event: unknown) => {
    const waiter = waiting.shift();
    if (waiter) waiter({ value: event, done: false });
    else queue.push(event);
  };
  const errorMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
  deliver({ type: "error", reason: "error", error: errorMessage });
  done = true;
  resolveResult(errorMessage);
  while (waiting.length) waiting.shift()!({ value: undefined, done: true });
  return {
    result: () => resultPromise,
    end(result?: unknown) {
      done = true;
      if (result !== undefined) resolveResult(result);
      while (waiting.length) waiting.shift()!({ value: undefined, done: true });
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length) yield queue.shift();
        else if (done) return;
        else {
          const next = await new Promise<{ value: unknown; done: boolean }>((resolve) => waiting.push(resolve));
          if (next.done) return;
          yield next.value;
        }
      }
    },
  };
}

const TRANSPORT_ERROR = "Gateway inference transport is not part of this catalog delivery; no request was sent.";

export function createGatewayProvider(host: GatewayProviderHost): GatewayProvider {
  const stream = (model: GatewayCatalogModel) => createAssistantErrorStream(model, TRANSPORT_ERROR);
  return {
    id: GATEWAY_PROVIDER_ID,
    name: "Gateway",
    auth: {
      apiKey: {
        name: "Gateway device credential",
        async check() {
          const profile = await host.activeProfile();
          return profile ? { type: "api_key", source: "Gateway device credential" } : undefined;
        },
        async resolve() {
          const profile = await host.activeProfile();
          if (!profile) return undefined;
          return {
            auth: { apiKey: profile.credential, baseUrl: profile.origin },
            env: { PI_GATEWAY_PROFILE: profile.account, PI_GATEWAY_ORIGIN: profile.origin },
            source: "Gateway device credential",
          };
        },
      },
    },
    getModels: () => host.catalog.models(),
    getAllModels: () => host.catalog.models(),
    refreshModels: async (context) => {
      const profile = await host.activeProfile();
      if (!profile) {
        await context.publish({ update: () => { host.catalog.invalidate({ clearSnapshot: true }); } });
        return;
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      const credential = context.credential?.type === "api_key" ? context.credential.key : undefined;
      const env = context.credential?.env;
      if (!credential || credential !== profile.credential
        || env?.PI_GATEWAY_PROFILE !== profile.account
        || env?.PI_GATEWAY_ORIGIN !== profile.origin) {
        return;
      }
      let operationGeneration: number | undefined;
      try {
        const outcome = await host.catalog.discover({
          client: host.clientFor(profile),
          profile,
          signal: context.signal,
          isProfileActive: () => host.isProfileActive(profile),
          onGeneration: (generation) => { operationGeneration = generation; },
        });
        if (outcome.status !== "updated" || !outcome.snapshot) return;
        const snapshot = outcome.snapshot;
        await context.publish({
          update: () => {
            if (!host.catalog.isCurrent(outcome.generation)) return;
            if (!host.isProfileActive(profile)) return;
            host.catalog.commit(snapshot);
          },
        });
      } catch (error) {
        if (error instanceof GatewayError && (error.code === "unauthorized" || error.code === "forbidden")) {
          const late = operationGeneration === undefined
            || !host.catalog.isCurrent(operationGeneration)
            || !host.isProfileActive(profile);
          if (late) return;
          if (error.code === "unauthorized") await host.onUnauthorized(error, profile);
          else await host.onForbidden(error, profile);
        }
        throw error;
      }
    },
    stream: (model) => stream(model),
    streamSimple: (model) => stream(model),
  };
}
