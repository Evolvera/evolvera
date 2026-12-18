import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayClient, GatewayError } from "./client.js";
import { createGatewaySimulator } from "./simulator.js";
import { GATEWAY_COMMAND, GATEWAY_ENV_URL, GATEWAY_PROVIDER_ID, SYNTHETIC_PROFILE, type GatewayProfile } from "./contract.js";
import { GATEWAY_CATALOG_COMPATIBILITY, GatewayCatalogStore, type GatewayCatalogProfile } from "./catalog.js";
import { createGatewayProvider } from "./provider.js";
import {
  GATEWAY_ALLOWED_ORIGINS_ENV,
  GATEWAY_ORIGIN_ERROR,
  gatewayDestinationLabel,
  parseAllowedGatewayOrigins,
  parseGatewayOrigin,
} from "./origin.js";
import { gatewayCredentialAccount, gatewayProfileAccount, maskGatewayIdentity, readGatewayIdentity } from "./identity.js";
import { requestSecret } from "./secret-input.js";
import { GatewayVaultUnavailableError, NativeGatewayVault, type GatewayVault } from "./vault.js";
import { createGatewayInferenceLedger, type GatewayInferenceLedger, type GatewayInferenceLimits } from "./inference.js";
import {
  GATEWAY_USAGE_STATUS_KEY,
  GatewayUsageController,
  resolveGatewayRouteIdFromModel,
} from "./usage.js";
import {
  describeGatewayOfflineError,
  describeGatewayRevokedStatus,
  describeGatewayStatus,
} from "./status.js";

interface ProfileReference {
  origin: string;
  account: string;
}

interface ModelRegistryLike {
  refresh(options?: {
    allowNetwork?: boolean;
    force?: boolean;
    providers?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ aborted?: boolean; errors?: ReadonlyMap<string, Error> } | undefined>;
}

interface SessionState {
  controller: AbortController;
  sessionId: string;
  credential?: string;
  reference?: ProfileReference;
  origin?: string;
  account?: string;
  profile?: GatewayProfile;
  providers?: readonly { id: string; health: string; operations: readonly string[] }[];
  ephemeral?: boolean;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  pendingRefresh?: Promise<void>;
  catalogError?: GatewayError;
  setStatus?: (key: string, text: string | undefined) => void;
  lastAuthFailure?: "revoked";
  model?: unknown;
  profileGeneration: number;
}

interface CommandContext {
  hasUI: boolean;
  mode?: string;
  sessionManager: { getSessionId(): string };
  modelRegistry?: ModelRegistryLike;
  model?: unknown;
  ui: {
    input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: T) => void) => unknown, options?: { signal?: AbortSignal }): Promise<T | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus?(key: string, text: string | undefined): void;
  };
}

export interface GatewayDependencies {
  vault: GatewayVault;
  fetchImpl?: typeof fetch;
  allowLoopback?: boolean;
  now?: () => number;
  inference?: { ledger?: GatewayInferenceLedger; limits?: Partial<GatewayInferenceLimits>; timeoutMs?: number };
}

const CREDENTIAL_SERVICE = "pi.gateway.device.v1";

function parseGatewayOriginValue(value: string, allowLoopback: boolean): string {
  try {
    return parseGatewayOrigin(value, { allowLoopback }).origin;
  } catch (cause) {
    const message = cause instanceof Error && cause.message ? cause.message : GATEWAY_ORIGIN_ERROR;
    throw new GatewayError(message, { code: "configuration", cause });
  }
}

function assertAllowedGatewayOrigin(origin: string, allowLoopback: boolean): string {
  let allowed: Set<string> | undefined;
  try {
    allowed = parseAllowedGatewayOrigins(process.env[GATEWAY_ALLOWED_ORIGINS_ENV], { allowLoopback });
  } catch (cause) {
    const message = cause instanceof Error && cause.message ? cause.message : "Invalid Gateway allowed-origin configuration.";
    throw new GatewayError(message, { code: "configuration", cause });
  }
  if (allowed && !allowed.has(origin)) {
    throw new GatewayError(`Gateway origin ${origin} is not listed in ${GATEWAY_ALLOWED_ORIGINS_ENV}.`, { code: "configuration" });
  }
  return origin;
}

function configuredOrigin(allowLoopback: boolean): string {
  const value = process.env[GATEWAY_ENV_URL];
  if (!value) throw new GatewayError("Set PI_GATEWAY_URL to an HTTPS origin before logging in.", { code: "configuration" });
  return assertAllowedGatewayOrigin(parseGatewayOriginValue(value, allowLoopback), allowLoopback);
}

async function resolveOrigin(ctx: CommandContext, signal: AbortSignal, allowLoopback: boolean): Promise<string | undefined> {
  if (process.env[GATEWAY_ENV_URL]) return configuredOrigin(allowLoopback);
  const entered = await ctx.ui.input("Gateway origin", "https://gateway.example.invalid", { signal });
  if (entered === undefined || !entered.trim()) return undefined;
  return assertAllowedGatewayOrigin(parseGatewayOriginValue(entered.trim(), allowLoopback), allowLoopback);
}

function vaultUnavailableError(): GatewayError {
  return new GatewayError(
    "Native Gateway credential storage is unavailable. Use /gateway login --ephemeral to opt in to a session-only credential.",
    { code: "configuration" },
  );
}

function createClient(origin: string, credential: string, fetchImpl: typeof fetch | undefined, allowLoopback: boolean): GatewayClient {
  assertAllowedGatewayOrigin(origin, allowLoopback);
  return new GatewayClient({ baseUrl: origin, allowLoopback, credentials: { async resolve() { return credential; } }, fetchImpl });
}

function invalidateRequests(state: SessionState): void {
  state.controller.abort();
  state.controller = new AbortController();
  state.profileGeneration += 1;
}

function clearSession(state: SessionState): void {
  delete state.credential;
  delete state.reference;
  delete state.origin;
  delete state.account;
  delete state.profile;
  delete state.providers;
  delete state.ephemeral;
}

function reportError(ctx: CommandContext, error: unknown): void {
  const message = error instanceof GatewayError ? `${error.message} [${error.code}]`
    : error instanceof Error ? error.message
      : "Gateway request failed.";
  ctx.ui.notify(message, "error");
}

async function restoreProfile(state: SessionState, vault: GatewayVault): Promise<boolean> {
  if (state.credential && (state.reference || state.ephemeral && state.origin)) return true;
  const stored = await vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId));
  if (!stored) return false;
  let reference: ProfileReference;
  try {
    const parsed = JSON.parse(stored) as ProfileReference;
    if (typeof parsed.origin !== "string" || typeof parsed.account !== "string" || !/^[a-f0-9]{64}$/.test(parsed.account)) return false;
    reference = parsed;
    new URL(reference.origin);
  } catch {
    return false;
  }
  const credential = await vault.read(CREDENTIAL_SERVICE, `credential:${reference.account}`);
  if (!credential) return false;
  state.credential = credential;
  state.reference = reference;
  state.account = reference.account;
  state.origin = reference.origin;
  state.ephemeral = false;
  return true;
}

async function clearStoredProfile(state: SessionState, vault: GatewayVault): Promise<void> {
  const reference = state.reference;
  const ephemeral = state.ephemeral;
  invalidateRequests(state);
  clearSession(state);
  if (ephemeral || !reference) return;
  let failure: unknown;
  try {
    await vault.remove(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId));
  } catch (error) {
    failure = error;
  }
  try {
    await vault.remove(CREDENTIAL_SERVICE, `credential:${reference.account}`);
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw new Error("Gateway local credential cleanup failed; inspect the native credential store.");
}

function helpText(): string {
  return [
    "/gateway login — authenticate and save this PI session in the native credential store.",
    "/gateway login --ephemeral — opt in to a session-only credential if native storage is unavailable.",
    "/gateway logout — remove the local credential for this device without revoking the device.",
    "/gateway refresh — refresh the authorized Gateway model catalog and publish it to PI's model selector.",
    "/gateway status — read the authenticated profile, provider catalog state, revision, model count and catalog date.",
    "/gateway usage [route_id] — read effective balance, limits and official quota for an authorized route.",
    "/gateway profile — read the authenticated device profile.",
    "/gateway test — read the bundled synthetic profile fixture without network access.",
  ].join("\n");
}

export interface GatewayCatalogCompatibilityExport {
  readonly compatibility: typeof GATEWAY_CATALOG_COMPATIBILITY;
  readonly providerId: typeof GATEWAY_PROVIDER_ID;
}

export const GATEWAY_EXTENSION_COMPATIBILITY: GatewayCatalogCompatibilityExport = Object.freeze({
  compatibility: GATEWAY_CATALOG_COMPATIBILITY,
  providerId: GATEWAY_PROVIDER_ID,
});

export function createGatewayExtension(dependencies: GatewayDependencies) {
  const inferenceLedger = dependencies.inference?.ledger ?? createGatewayInferenceLedger();
  const extension = (pi: ExtensionAPI): void => {
    let session: SessionState | undefined;
    const catalog = new GatewayCatalogStore();
    const allowLoopback = dependencies.allowLoopback ?? false;

    function isProfileActive(profile: GatewayCatalogProfile): boolean {
      const state = session;
      if (!state || state.credential !== profile.credential) return false;
      const origin = state.reference?.origin ?? state.origin;
      const account = state.reference?.account ?? state.account;
      return origin === profile.origin && account === profile.account;
    }

    async function activeProfileFor(state: SessionState): Promise<GatewayCatalogProfile | undefined> {
      try {
        if (!state.credential) {
          if (!(await restoreProfile(state, dependencies.vault))) return undefined;
        }
      } catch {
        return undefined;
      }
      const origin = state.reference?.origin ?? state.origin;
      const account = state.reference?.account ?? state.account;
      if (!state.credential || !origin || !account) return undefined;
      return { origin, account, credential: state.credential };
    }

    function clientForProfile(profile: GatewayCatalogProfile): GatewayClient {
      return createClient(profile.origin, profile.credential, dependencies.fetchImpl, allowLoopback);
    }

    const usageController = new GatewayUsageController({
      catalog,
      ledger: inferenceLedger,
      activeProfile: async () => {
        const state = session;
        return state ? activeProfileFor(state) : undefined;
      },
      isProfileActive: (profile) => isProfileActive(profile),
      clientFor: (profile) => clientForProfile(profile),
      onUnauthorized: async (error, profile) => { await handleCatalogUnauthorized(error, profile); },
      setFooter: (text) => { session?.setStatus?.(GATEWAY_USAGE_STATUS_KEY, text); },
      notify: (message, type) => { session?.notify?.(message, type); },
      signal: () => session?.controller.signal,
      profileGeneration: () => session?.profileGeneration ?? 0,
      activeRouteId: () => resolveGatewayRouteIdFromModel(session?.model, catalog),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });

    async function handleCatalogUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void> {
      if (!isProfileActive(profile)) return;
      catalog.invalidateForProfile(profile);
      const state = session;
      if (state) {
        state.catalogError = error;
        state.lastAuthFailure = "revoked";
      }
      usageController.reset();
      if (state) {
        try {
          await clearStoredProfile(state, dependencies.vault);
        } catch {
          clearSession(state);
          state.notify?.("Gateway local credential cleanup failed; inspect the native credential store.", "error");
        }
      }
      if (!state || session !== state || state.credential !== undefined) return;
      state.notify?.("Gateway credential rejected; gateway models were removed. Run /gateway login to choose an authorized profile.", "error");
    }

    async function handleCatalogForbidden(error: GatewayError, profile: GatewayCatalogProfile): Promise<void> {
      if (!isProfileActive(profile)) return;
      catalog.invalidateForProfile(profile);
      if (session) session.catalogError = error;
      usageController.reset();
      session?.notify?.("Gateway catalog permission denied; gateway models were removed. Review Gateway access and run /gateway refresh or /gateway login.", "warning");
    }

    async function triggerCatalogRefresh(
      ctx: CommandContext,
      state: SessionState,
      options: { force?: boolean; signal?: AbortSignal } = {},
    ): Promise<{ updated: boolean; revision?: string; modelCount: number }> {
      const registry = ctx.modelRegistry;
      if (!registry?.refresh) {
        return { updated: false, revision: catalog.current?.revision, modelCount: catalog.models().length };
      }
      state.catalogError = undefined;
      const result = await registry.refresh({
        providers: [GATEWAY_PROVIDER_ID],
        allowNetwork: true,
        force: options.force ?? true,
        signal: options.signal ?? state.controller.signal,
      });
      if (result?.aborted) throw state.catalogError ?? new GatewayError("Gateway catalog refresh was cancelled.", { code: "cancelled" });
      const refreshError = result?.errors?.get(GATEWAY_PROVIDER_ID) ?? state.catalogError;
      if (refreshError) throw refreshError;
      await usageController.onCatalogRefresh();
      return {
        updated: catalog.outcome?.status === "updated",
        revision: catalog.current?.revision ?? catalog.outcome?.revision,
        modelCount: catalog.models().length,
      };
    }

    async function clearCatalogFromRegistry(ctx: CommandContext, state: SessionState): Promise<void> {
      const registry = ctx.modelRegistry;
      if (!registry?.refresh) return;
      try {
        await registry.refresh({ providers: [GATEWAY_PROVIDER_ID], allowNetwork: false, signal: state.controller.signal });
      } catch {
        // The local snapshot is already cleared; PI removes unavailable models on its next availability pass.
      }
    }

    async function awaitPendingRefresh(state: SessionState): Promise<void> {
      const pending = state.pendingRefresh;
      if (!pending) return;
      try {
        await pending;
      } catch {
        // Background resume failures were recorded by the trigger; explicit commands re-attempt.
      }
    }

    async function cleanupUnauthorized(ctx: CommandContext, state: SessionState, error: unknown): Promise<boolean> {
      if (error instanceof GatewayError && error.code === "unauthorized") {
        const account = state.reference?.account ?? state.account;
        const origin = state.reference?.origin ?? state.origin;
        state.lastAuthFailure = "revoked";
        usageController.reset();
        catalog.invalidate({ clearSnapshot: true, account, origin });
        try {
          await clearStoredProfile(state, dependencies.vault);
        } catch {
          clearSession(state);
          reportError(ctx, new Error("Gateway local credential cleanup failed; inspect the native credential store."));
          return false;
        }
      }
      return true;
    }

    pi.on("session_start", (_event, rawContext) => {
      usageController.reset();
      session?.controller.abort();
      catalog.invalidate({ clearSnapshot: true });
      const ctx = rawContext as unknown as CommandContext;
      const state: SessionState = { controller: new AbortController(), sessionId: ctx.sessionManager.getSessionId(), profileGeneration: 0 };
      state.notify = (message, type) => ctx.ui.notify(message, type);
      if (typeof ctx.ui.setStatus === "function") state.setStatus = (key, text) => ctx.ui.setStatus!(key, text);
      state.model = ctx.model;
      session = state;
      if (ctx.modelRegistry?.refresh) {
        state.pendingRefresh = (async () => {
          try {
            const profile = await activeProfileFor(state);
            if (!profile) return;
            await triggerCatalogRefresh(ctx, state, { force: true, signal: state.controller.signal });
          } catch {
            // Resume refresh failures surface on the next explicit command.
          }
        })();
      }
    });

    pi.on("session_shutdown", () => {
      usageController.reset();
      session?.controller.abort();
      catalog.invalidate({ clearSnapshot: true });
      session = undefined;
    });

    pi.on("model_select", async (event) => {
      const state = session;
      if (state) state.model = event.model;
      await usageController.onModelSelect(event.model);
    });

    const host = {
      catalog,
      activeProfile: async (): Promise<GatewayCatalogProfile | undefined> => {
        const state = session;
        return state ? activeProfileFor(state) : undefined;
      },
      isProfileActive,
      clientFor: clientForProfile,
      onUnauthorized: handleCatalogUnauthorized,
      onForbidden: handleCatalogForbidden,
      inference: {
        ledger: inferenceLedger,
        ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
        ...(dependencies.inference?.limits ? { limits: dependencies.inference.limits } : {}),
        ...(Number.isSafeInteger(dependencies.inference?.timeoutMs) && dependencies.inference!.timeoutMs! > 0
          ? { timeoutMs: dependencies.inference!.timeoutMs }
          : {}),
        signal: () => session?.controller.signal,
      },
    };
    pi.registerProvider(createGatewayProvider(host) as never);

    pi.registerCommand(GATEWAY_COMMAND, {
      description: "Connect PI to the configured Gateway",
      getHelp: helpText,
      handler: async (args, rawContext) => {
        const ctx = rawContext as unknown as CommandContext;
        const state = session ?? { controller: new AbortController(), sessionId: ctx.sessionManager.getSessionId(), profileGeneration: 0 };
        state.notify = (message, type) => ctx.ui.notify(message, type);
        if (typeof ctx.ui.setStatus === "function") state.setStatus = (key, text) => ctx.ui.setStatus!(key, text);
        state.model = ctx.model;
        session = state;
        const [command, option] = args.trim().split(/\s+/, 2);
        if (!command || command === "help") {
          ctx.ui.notify(helpText(), "info");
          return;
        }
        if (command === "login") {
          if (option !== undefined && option !== "--ephemeral") {
            ctx.ui.notify("Do not pass the Gateway credential as a command argument; use the secure prompt.", "error");
            return;
          }
          if (ctx.mode !== "tui" || !ctx.hasUI) {
            ctx.ui.notify("Run Gateway login from an interactive PI TUI; credentials are never accepted as command arguments.", "error");
            return;
          }
          try {
            await awaitPendingRefresh(state);
            const origin = await resolveOrigin(ctx, state.controller.signal, allowLoopback);
            if (!origin) return;
            if (!state.credential) {
              try {
                await restoreProfile(state, dependencies.vault);
              } catch (error) {
                if (!(error instanceof GatewayVaultUnavailableError)) throw error;
                if (option !== "--ephemeral") throw vaultUnavailableError();
              }
            }
            const destination = gatewayDestinationLabel(origin);
            if (!await ctx.ui.confirm("Confirm Gateway destination?", `Send the device credential over HTTPS to ${destination}?`)) return;
            const candidate = await requestSecret(ctx.ui, state.controller.signal);
            if (!candidate) return;
            const result = await createClient(origin, candidate, dependencies.fetchImpl, allowLoopback).readProfile(state.controller.signal);
            if (!result.value) throw new GatewayError("Gateway did not return an authenticated profile.", { code: "invalid_contract" });
            const identity = readGatewayIdentity(result.value);
            const account = gatewayCredentialAccount(origin, identity);
            if (state.credential && !await ctx.ui.confirm("Switch Gateway profile?", `Switch to ${origin} as ${maskGatewayIdentity(identity)}?`)) return;
            const previousAccount = state.reference?.account ?? state.account;
            const previousOrigin = state.reference?.origin ?? state.origin;
            if (option === "--ephemeral") {
              if (!await ctx.ui.confirm("Use an ephemeral Gateway session?", "The credential will not survive a PI restart.")) return;
              invalidateRequests(state);
              if (state.reference) await clearStoredProfile(state, dependencies.vault);
              else {
                invalidateRequests(state);
                clearSession(state);
              }
              catalog.invalidate({ clearSnapshot: true, account: previousAccount, origin: previousOrigin });
              state.credential = candidate;
              state.origin = origin;
              state.account = account;
              state.profile = result.value;
              state.ephemeral = true;
            } else {
              const previous = state.reference;
              const existingTargetCredential = await dependencies.vault.read(CREDENTIAL_SERVICE, `credential:${account}`);
              try {
                await dependencies.vault.write(CREDENTIAL_SERVICE, `credential:${account}`, candidate);
                await dependencies.vault.write(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId), JSON.stringify({ origin, account } satisfies ProfileReference));
              } catch (error) {
                if (existingTargetCredential !== undefined) {
                  await dependencies.vault.write(CREDENTIAL_SERVICE, `credential:${account}`, existingTargetCredential).catch(() => undefined);
                } else {
                  await dependencies.vault.remove(CREDENTIAL_SERVICE, `credential:${account}`).catch(() => undefined);
                }
                throw error;
              }
              invalidateRequests(state);
              clearSession(state);
              catalog.invalidate({ clearSnapshot: true, account: previousAccount, origin: previousOrigin });
              state.credential = candidate;
              state.reference = { origin, account };
              state.origin = origin;
              state.account = account;
              state.profile = result.value;
              if (previous && previous.account !== account) {
                try {
                  await dependencies.vault.remove(CREDENTIAL_SERVICE, `credential:${previous.account}`);
                } catch {
                  ctx.ui.notify("Gateway profile connected, but the previous local credential could not be removed.", "error");
                  return;
                }
              }
            }
            usageController.reset();
            state.lastAuthFailure = undefined;
            ctx.ui.notify(`Connected to ${origin} as ${maskGatewayIdentity(identity)}.`, "info");
            if (ctx.modelRegistry?.refresh) {
              try {
                await triggerCatalogRefresh(ctx, state, { force: true, signal: state.controller.signal });
              } catch (error) {
                reportError(ctx, error);
              }
            }
          } catch (error) {
            reportError(ctx, error instanceof GatewayVaultUnavailableError ? vaultUnavailableError() : error);
          }
          return;
        }
        if (command === "logout") {
          try {
            usageController.reset();
            state.lastAuthFailure = undefined;
            invalidateRequests(state);
            if (!state.credential && !state.ephemeral) await restoreProfile(state, dependencies.vault);
            const previousAccount = state.reference?.account ?? state.account;
            const previousOrigin = state.reference?.origin ?? state.origin;
            catalog.invalidate({ clearSnapshot: true, account: previousAccount, origin: previousOrigin });
            await clearStoredProfile(state, dependencies.vault);
            await clearCatalogFromRegistry(ctx, state);
            ctx.ui.notify("Gateway disconnected from this PI session; the device credential was not revoked.", "info");
          } catch (error) {
            reportError(ctx, error);
          }
          return;
        }
        if (command === "refresh") {
          let requestAccount: string | undefined;
          try {
            await awaitPendingRefresh(state);
            if (!await restoreProfile(state, dependencies.vault)) {
              if (state.ephemeral && state.credential) {
                state.origin = state.origin ?? configuredOrigin(allowLoopback);
              } else {
                throw new GatewayError("Configure a Gateway device credential with /gateway login.", { code: "authentication" });
              }
            }
            const origin = state.reference?.origin ?? state.origin ?? configuredOrigin(allowLoopback);
            if (state.reference) {
              state.origin = state.reference.origin;
              state.account = state.reference.account;
            } else {
              state.origin = origin;
            }
            if (!ctx.modelRegistry?.refresh) {
              throw new GatewayError("PI model registry is unavailable; cannot publish the Gateway catalog.", { code: "configuration" });
            }
            requestAccount = state.reference?.account ?? state.account;
            const outcome = await triggerCatalogRefresh(ctx, state, { force: true, signal: state.controller.signal });
            if (state.credential !== undefined && (state.reference?.account ?? state.account) !== requestAccount) return;
            const unchanged = catalog.outcome?.status === "not-modified";
            ctx.ui.notify(`Gateway catalog ${unchanged ? "unchanged" : "refreshed"} (revision ${outcome.revision ?? "unknown"}, ${outcome.modelCount} model(s)).`, "info");
          } catch (error) {
            if (requestAccount !== undefined && state.credential !== undefined && (state.reference?.account ?? state.account) !== requestAccount) return;
            if (!await cleanupUnauthorized(ctx, state, error)) return;
            reportError(ctx, error);
          }
          return;
        }
        if (command === "usage") {
          const usageTokens = args.trim().split(/\s+/).slice(1);
          if (usageTokens.length > 1) {
            ctx.ui.notify("Usage: /gateway usage [route_id].", "warning");
            return;
          }
          const requestedRoute = usageTokens[0];
          try {
            await awaitPendingRefresh(state);
            await usageController.requestUsage(requestedRoute ? { routeId: requestedRoute } : {});
          } catch (error) {
            if (error instanceof GatewayError && error.code === "cancelled") return;
            const unauthorized = error instanceof GatewayError && error.code === "unauthorized";
            if (unauthorized) {
              if (!await cleanupUnauthorized(ctx, state, error)) return;
              if (session !== state || state.credential !== undefined) return;
              ctx.ui.notify(`${describeGatewayRevokedStatus()} [unauthorized]`, "error");
              return;
            }
            if (error instanceof GatewayError && (error.code === "network" || error.code === "timeout" || error.code === "unavailable")) {
              ctx.ui.notify(`Gateway usage offline: ${error.message} [${error.code}]`, "error");
              return;
            }
            if (error instanceof GatewayError && error.code === "forbidden") {
              ctx.ui.notify(`Gateway usage access denied: ${error.message} [${error.code}]`, "error");
              return;
            }
            reportError(ctx, error);
          }
          return;
        }
        if (command === "status" || command === "profile") {
          let startGeneration = state.profileGeneration;
          let current: (() => boolean) | undefined;
          try {
            await awaitPendingRefresh(state);
            if (session !== state) return;
            startGeneration = state.profileGeneration;
            if (!await restoreProfile(state, dependencies.vault)) {
              if (session !== state || state.profileGeneration !== startGeneration) return;
              if (state.ephemeral && state.credential) {
                state.origin = state.origin ?? configuredOrigin(allowLoopback);
              } else {
                const revoked = state.lastAuthFailure === "revoked";
                if (revoked) throw new GatewayError(describeGatewayRevokedStatus(), { code: "unauthorized" });
                throw new GatewayError("Configure a Gateway device credential with /gateway login.", { code: "authentication" });
              }
            }
            if (session !== state || state.profileGeneration !== startGeneration) return;
            const active = await activeProfileFor(state);
            if (session !== state || state.profileGeneration !== startGeneration) return;
            if (!active) throw new GatewayError("Configure a Gateway device credential with /gateway login.", { code: "authentication" });
            const generation = startGeneration;
            const signal = state.controller.signal;
            current = () => session === state && state.profileGeneration === generation && isProfileActive(active);
            if (!current()) return;
            const profileResult = await clientForProfile(active).readProfile(signal);
            if (!current()) return;
            if (command === "profile") {
              state.profile = profileResult.value;
              ctx.ui.notify("Authenticated profile read completed.", "info");
              return;
            }
            const providersResult = await clientForProfile(active).listProviders({ signal });
            if (!current()) return;
            state.profile = profileResult.value;
            state.providers = providersResult.value;
            state.lastAuthFailure = undefined;
            const identity = readGatewayIdentity(profileResult.value);
            const released = catalog.current;
            const catalogSnapshot = released && released.profile.origin === active.origin && released.profile.account === active.account
              ? { revision: released.revision, fetchedAt: released.fetchedAt, modelCount: released.models.length }
              : undefined;
            const description = describeGatewayStatus({
              origin: active.origin,
              identity,
              providers: providersResult.value,
              providerRevision: providersResult.revision,
              ...(catalogSnapshot ? { catalog: catalogSnapshot } : {}),
              now: dependencies.now ? dependencies.now() : Date.now(),
            });
            ctx.ui.notify(description.text, description.state === "connected" ? "info" : "warning");
          } catch (error) {
            if (current) {
              if (!current()) return;
            } else if (session !== state || state.profileGeneration !== startGeneration) {
              return;
            }
            const gatewayError = error instanceof GatewayError ? error : undefined;
            const unauthorized = gatewayError?.code === "unauthorized";
            const offline = gatewayError !== undefined
              && (gatewayError.code === "network" || gatewayError.code === "timeout" || gatewayError.code === "unavailable");
            if (unauthorized) {
              const wasRevoked = state.lastAuthFailure === "revoked";
              if (!await cleanupUnauthorized(ctx, state, error)) return;
              if (session !== state || state.credential !== undefined) return;
              if (wasRevoked) ctx.ui.notify(`${describeGatewayRevokedStatus()} [unauthorized]`, "error");
              else reportError(ctx, error);
              return;
            }
            if (!await cleanupUnauthorized(ctx, state, error)) return;
            if (offline && gatewayError) {
              ctx.ui.notify(describeGatewayOfflineError({ message: gatewayError.message, code: gatewayError.code }), "error");
              return;
            }
            reportError(ctx, error);
          }
          return;
        }
        if (command === "test") {
          try {
            const simulator = createGatewaySimulator();
            const client = new GatewayClient({
              baseUrl: "https://gateway.synthetic.invalid",
              credentials: { async resolve() { return "synthetic-device-credential"; } },
              fetchImpl: simulator.fetch,
            });
            await client.readProfile(state.controller.signal);
            ctx.ui.notify(`Synthetic profile read: ${String(SYNTHETIC_PROFILE.profile.display_name)} (${SYNTHETIC_PROFILE.fixture}); no network request was made.`, "info");
          } catch (error) {
            reportError(ctx, error);
          }
          return;
        }
        ctx.ui.notify(`Unknown /gateway command: ${command}. Use /gateway help.`, "warning");
      },
    });
  };
  return Object.assign(extension, { inferenceLedger });
}

export default function gatewayExtension(pi: ExtensionAPI): void {
  createGatewayExtension({ vault: new NativeGatewayVault() })(pi);
}
