import { GatewayError, type GatewayClient } from "./client.js";
import type { GatewayCatalogModel, GatewayCatalogProfile, GatewayCatalogStore } from "./catalog.js";
import { GATEWAY_PROVIDER_ID } from "./contract.js";
import { createGatewayInferenceLedger, type GatewayInferenceHost } from "./inference.js";
import { createGatewayResilientStream } from "./alternatives.js";

export interface GatewayProviderHost {
  readonly catalog: GatewayCatalogStore;
  activeProfile(): Promise<GatewayCatalogProfile | undefined>;
  isProfileActive(profile: GatewayCatalogProfile): boolean;
  clientFor(profile: GatewayCatalogProfile): GatewayClient;
  onUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  onForbidden(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  onCatalogChange?(): void;
  authenticationError?(): string | undefined;
  revalidateProfile?(profile: GatewayCatalogProfile): Promise<boolean>;
  readonly inference?: GatewayInferenceHost;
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

export function createGatewayProvider(host: GatewayProviderHost): GatewayProvider {
  const inference = host.inference ?? { ledger: createGatewayInferenceLedger() };
  const inferenceHosts = {
    catalog: host.catalog,
    activeProfile: () => host.activeProfile(),
    isProfileActive: (candidate: GatewayCatalogProfile) => host.isProfileActive(candidate),
    onUnauthorized: (error: GatewayError, candidate: GatewayCatalogProfile) => host.onUnauthorized(error, candidate),
    onForbidden: (error: GatewayError, candidate: GatewayCatalogProfile) => host.onForbidden(error, candidate),
    ...(host.authenticationError ? { authenticationError: () => host.authenticationError?.() } : {}),
    ...(host.revalidateProfile ? { revalidateProfile: (profile: GatewayCatalogProfile) => host.revalidateProfile!(profile) } : {}),
    inference,
  };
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
          if (!profile) {
            const failure = host.authenticationError?.();
            if (failure) throw new GatewayError(failure, { code: "authentication" });
            return undefined;
          }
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
        await context.publish({ update: () => { host.catalog.invalidate({ clearSnapshot: true }); host.onCatalogChange?.(); } });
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
            host.onCatalogChange?.();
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
    stream: (model, context, options) => createGatewayResilientStream(inferenceHosts, model, context, options, false),
    streamSimple: (model, context, options) => createGatewayResilientStream(inferenceHosts, model, context, options, true),
  };
}
