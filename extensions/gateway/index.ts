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
import { gatewayDelegationAncestors } from "./delegation.js";
import { homedir } from "node:os";
import { join } from "node:path";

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
  parentSessionFile?: string;
  parentSessionId?: string;
  delegated?: boolean;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  pendingRefresh?: Promise<void>;
  catalogError?: GatewayError;
}

interface CommandContext {
  hasUI: boolean;
  mode?: string;
  sessionManager: { getSessionId(): string; getHeader?(): { parentSession?: unknown } | null | undefined };
  modelRegistry?: ModelRegistryLike;
  ui: {
    input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: T) => void) => unknown, options?: { signal?: AbortSignal }): Promise<T | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

export interface GatewayDependencies {
  vault: GatewayVault;
  fetchImpl?: typeof fetch;
  allowLoopback?: boolean;
  inference?: { ledger?: GatewayInferenceLedger; limits?: Partial<GatewayInferenceLimits>; timeoutMs?: number };
}

const CREDENTIAL_SERVICE = "pi.gateway.device.v1";
const SHARED_PROVIDER_SYMBOL = Symbol.for("pi.gateway.runtimeProvider");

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
}

function clearSession(state: SessionState): void {
  delete state.credential;
  delete state.reference;
  delete state.origin;
  delete state.account;
  delete state.profile;
  delete state.providers;
  delete state.ephemeral;
  delete state.parentSessionFile;
  delete state.parentSessionId;
  delete state.delegated;
}

function parseProfileReference(raw: string | undefined): ProfileReference | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as ProfileReference;
    if (typeof parsed.origin !== "string" || typeof parsed.account !== "string" || !/^[a-f0-9]{64}$/.test(parsed.account)) return undefined;
    new URL(parsed.origin);
    return { origin: parsed.origin, account: parsed.account };
  } catch {
    return undefined;
  }
}

interface SharedProviderSlot {
  provider: unknown;
}

function runtimeProviderSlots(): WeakMap<object, SharedProviderSlot> {
  const holder = globalThis as unknown as Record<symbol, WeakMap<object, SharedProviderSlot> | undefined>;
  const existing = holder[SHARED_PROVIDER_SYMBOL];
  if (existing) return existing;
  const slots = new WeakMap<object, SharedProviderSlot>();
  holder[SHARED_PROVIDER_SYMBOL] = slots;
  return slots;
}

function expandHome(value: string): string {
  const home = homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

function gatewaySessionsRoots(): readonly string[] {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configured ? expandHome(configured) : join(homedir(), ".pi", "agent");
  const roots = [join(agentDir, "sessions")];
  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (sessionDir) roots.push(expandHome(sessionDir));
  return roots;
}

function reportError(ctx: CommandContext, error: unknown): void {
  const message = error instanceof GatewayError ? `${error.message} [${error.code}]`
    : error instanceof Error ? error.message
      : "Gateway request failed.";
  ctx.ui.notify(message, "error");
}

async function delegatedProfile(state: SessionState, vault: GatewayVault): Promise<{ reference: ProfileReference; parentSessionId: string; credential: string } | undefined> {
  if (!state.parentSessionFile) return undefined;
  for (const ancestor of gatewayDelegationAncestors(state.parentSessionFile, gatewaySessionsRoots())) {
    const reference = parseProfileReference(await vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(ancestor.sessionId)));
    if (!reference) continue;
    const credential = await vault.read(CREDENTIAL_SERVICE, `credential:${reference.account}`);
    if (!credential) return undefined;
    return { reference, parentSessionId: ancestor.sessionId, credential };
  }
  return undefined;
}

async function restoreProfile(state: SessionState, vault: GatewayVault): Promise<boolean> {
  if (state.credential && (state.reference || state.ephemeral && state.origin)) return true;
  const reference = parseProfileReference(await vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId)));
  if (reference) {
    const credential = await vault.read(CREDENTIAL_SERVICE, `credential:${reference.account}`);
    if (!credential) return false;
    state.credential = credential;
    state.reference = reference;
    state.account = reference.account;
    state.origin = reference.origin;
    state.ephemeral = false;
    return true;
  }
  const delegated = await delegatedProfile(state, vault);
  if (!delegated) return false;
  state.credential = delegated.credential;
  state.reference = delegated.reference;
  state.account = delegated.reference.account;
  state.origin = delegated.reference.origin;
  state.ephemeral = false;
  state.parentSessionId = delegated.parentSessionId;
  state.delegated = true;
  return true;
}

async function clearStoredProfile(state: SessionState, vault: GatewayVault): Promise<void> {
  const reference = state.reference;
  const ephemeral = state.ephemeral;
  const delegated = state.delegated === true;
  invalidateRequests(state);
  clearSession(state);
  if (ephemeral || delegated || !reference) return;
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
    "/gateway status — read the authenticated profile and provider catalog.",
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

    async function handleCatalogUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void> {
      if (!isProfileActive(profile)) return;
      catalog.invalidateForProfile(profile);
      const state = session;
      if (state) state.catalogError = error;
      if (state) {
        try {
          await clearStoredProfile(state, dependencies.vault);
        } catch {
          clearSession(state);
          state.notify?.("Gateway local credential cleanup failed; inspect the native credential store.", "error");
        }
      }
      state?.notify?.("Gateway credential rejected; gateway models were removed. Run /gateway login to choose an authorized profile.", "error");
    }

    async function handleCatalogForbidden(error: GatewayError, profile: GatewayCatalogProfile): Promise<void> {
      if (!isProfileActive(profile)) return;
      catalog.invalidateForProfile(profile);
      if (session) session.catalogError = error;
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

    let provider: unknown;
    let boundRuntime: object | undefined;

    function shareRuntimeProvider(ctx: CommandContext): void {
      const runtime = (ctx.modelRegistry as { runtime?: unknown } | undefined)?.runtime;
      if (!runtime || typeof runtime !== "object") return;
      boundRuntime = runtime;
      const slots = runtimeProviderSlots();
      const existing = slots.get(runtime);
      if (!existing) {
        slots.set(runtime, { provider });
        return;
      }
      if (existing.provider === provider) return;
      try {
        pi.registerProvider(existing.provider as never);
      } catch {
        // The canonical provider keeps serving this runtime when re-registration is rejected.
      }
    }

    function sessionInitialState(ctx: CommandContext): SessionState {
      const state: SessionState = { controller: new AbortController(), sessionId: ctx.sessionManager.getSessionId() };
      let header: { parentSession?: unknown } | null | undefined;
      try {
        header = ctx.sessionManager.getHeader?.();
      } catch {
        header = undefined;
      }
      if (typeof header?.parentSession === "string" && header.parentSession) state.parentSessionFile = header.parentSession;
      return state;
    }

    pi.on("session_start", (_event, rawContext) => {
      session?.controller.abort();
      catalog.invalidate({ clearSnapshot: true });
      const ctx = rawContext as unknown as CommandContext;
      const state = sessionInitialState(ctx);
      state.notify = (message, type) => ctx.ui.notify(message, type);
      session = state;
      shareRuntimeProvider(ctx);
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
        if (state.parentSessionFile) return state.pendingRefresh;
      }
    });

    pi.on("session_shutdown", () => {
      const state = session;
      state?.controller.abort();
      if (state?.delegated) {
        state.controller = new AbortController();
        state.notify = () => undefined;
        return;
      }
      if (boundRuntime) {
        const slots = runtimeProviderSlots();
        if (slots.get(boundRuntime)?.provider === provider) slots.delete(boundRuntime);
        boundRuntime = undefined;
      }
      catalog.invalidate({ clearSnapshot: true });
      session = undefined;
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
        session: () => session
          ? {
            sessionId: session.sessionId,
            ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
            ...(session.delegated ? { delegated: true } : {}),
          }
          : undefined,
        ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
        ...(dependencies.inference?.limits ? { limits: dependencies.inference.limits } : {}),
        ...(Number.isSafeInteger(dependencies.inference?.timeoutMs) && dependencies.inference!.timeoutMs! > 0
          ? { timeoutMs: dependencies.inference!.timeoutMs }
          : {}),
        signal: () => session?.controller.signal,
      },
    };
    provider = createGatewayProvider(host);
    pi.registerProvider(provider as never);

    pi.registerCommand(GATEWAY_COMMAND, {
      description: "Connect PI to the configured Gateway",
      getHelp: helpText,
      handler: async (args, rawContext) => {
        const ctx = rawContext as unknown as CommandContext;
        const state = session ?? sessionInitialState(ctx);
        state.notify = (message, type) => ctx.ui.notify(message, type);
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
        if (command === "status" || command === "profile") {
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
            const client = createClient(origin, state.credential!, dependencies.fetchImpl, allowLoopback);
            const profile = await client.readProfile(state.controller.signal);
            if (command === "profile") {
              state.profile = profile.value;
              ctx.ui.notify("Authenticated profile read completed.", "info");
              return;
            }
            const providers = await client.listProviders({ signal: state.controller.signal });
            state.profile = profile.value;
            state.providers = providers.value;
            const identity = readGatewayIdentity(profile.value);
            ctx.ui.notify(`Connected to ${origin} as ${maskGatewayIdentity(identity)} (${identity.organization}); providers: ${providers.value.map((provider) => provider.id).join(", ")}.`, "info");
          } catch (error) {
            if (!await cleanupUnauthorized(ctx, state, error)) return;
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
