import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayClient, GatewayError } from "./client.js";
import { createGatewaySimulator } from "./simulator.js";
import { GATEWAY_COMMAND, GATEWAY_ENV_URL, GATEWAY_PROVIDER_ID, GATEWAY_RECOVERY_ENTRY_TYPE, GATEWAY_RECOVERY_STATUS_KEY, SYNTHETIC_PROFILE, type GatewayProfile } from "./contract.js";
import { GATEWAY_CATALOG_COMPATIBILITY, GatewayCatalogStore, type GatewayCatalogModel, type GatewayCatalogProfile } from "./catalog.js";
import { createGatewayProvider } from "./provider.js";
import { gatewayHostCompatibility } from "./compatibility.js";
import { gatewayCorporateProfileActive, gatewayCorporateProfileRepairGuidance, readGatewayCorporateProfile, resolveGatewayCorporateOrigin } from "./corporate-profile.js";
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
import { GATEWAY_CONTROLS_OFF, GatewayControlStore, evaluateGatewayRouteControls, gatewayRouteIdentity, type GatewayRouteIdentity } from "./controls.js";
import {
  GATEWAY_DELEGATION_ENV,
  clearGatewaySessionPolicy,
  gatewayDelegationHeartbeatMs,
  gatewayProfileReferenceGeneration,
  gatewayPolicyActive,
  isValidDelegationToken,
  issueDelegationGrant,
  readDelegationGrant,
  readGatewaySessionPolicy,
  registerDelegationBroker,
  renewDelegationGrantsForParent,
  revokeDelegationGrantsForParent,
  unregisterDelegationBroker,
  validateDelegationGrant,
  writeGatewaySessionPolicy,
  type GatewayDelegationBrokerEntry,
  type GatewayDelegationGrant,
} from "./delegation.js";
import {
  GatewayRecoveryController,
  restorePendingRecovery,
  type GatewayRecoveryBranchEntry,
  type GatewayRecoveryCheckpoint,
  type GatewayRecoveryReplayPlan,
  type GatewayRecoveryTiming,
} from "./recovery.js";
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
  getAll?(): readonly { provider?: unknown; id?: unknown; api?: unknown }[];
  getRegisteredProviderConfig?(providerId: string): unknown;
  getRegisteredNativeProvider?(providerId: string): unknown;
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
  delegationToken?: string;
  delegationError?: string;
  delegationWatch?: ReturnType<typeof setInterval>;
  delegationHeartbeat?: ReturnType<typeof setInterval>;
  brokerEntry?: GatewayDelegationBrokerEntry;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  pendingRefresh?: Promise<void>;
  catalogError?: GatewayError;
  setStatus?: (key: string, text: string | undefined) => void;
  lastAuthFailure?: "revoked";
  model?: unknown;
  profileGeneration: number;
  onDelegationInvalidated?: () => void;
}

interface CommandContext {
  hasUI: boolean;
  mode?: string;
  sessionManager: {
    getSessionId(): string;
    getHeader?(): { parentSession?: unknown } | null | undefined;
    getLeafId?(): string | null;
    getBranch?(): readonly unknown[];
    getSessionFile?(): string | null | undefined;
    getSessionDir?(): string | null | undefined;
  };
  modelRegistry?: ModelRegistryLike;
  model?: { provider?: string; id?: string };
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
  /** Test-harness-only host version override; production callers must leave it unset. */
  hostVersion?: string;
  fetchImpl?: typeof fetch;
  allowLoopback?: boolean;
  now?: () => number;
  inference?: { ledger?: GatewayInferenceLedger; limits?: Partial<GatewayInferenceLimits>; timeoutMs?: number };
  recovery?: Partial<GatewayRecoveryTiming>;
}

const GATEWAY_RECOVERY_TRIGGER_TYPE = "gateway-recovery-trigger";
const GATEWAY_RECOVERY_NOTICE_TYPE = "gateway-recovery-notice";
const GATEWAY_RECOVERY_TRIGGER_TEXT = "Continue the interrupted Gateway request for the active session branch.";

const CREDENTIAL_SERVICE = "pi.gateway.device.v1";
const SHARED_PROVIDER_SYMBOL = Symbol.for("pi.gateway.runtimeProvider");
const DELEGATION_WATCH_MS = 100;
const DELEGATION_INVALID_MESSAGE = "Gateway delegation for this session is no longer valid; request a new delegation or run /gateway login.";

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
  const corporate = resolveGatewayCorporateOrigin({ allowLoopback });
  const value = process.env[GATEWAY_ENV_URL];
  if (corporate) {
    if (value && value.trim()) {
      const envOrigin = assertAllowedGatewayOrigin(parseGatewayOriginValue(value, allowLoopback), allowLoopback);
      if (envOrigin !== corporate) {
        throw new GatewayError(`PI_GATEWAY_URL ${envOrigin} conflicts with the configured corporate Gateway destination ${corporate}. Remove PI_GATEWAY_URL or align it with the corporate profile, then restart PI or run /reload.`, { code: "configuration" });
      }
    }
    return corporate;
  }
  if (!value) throw new GatewayError("Set PI_GATEWAY_URL to an HTTPS origin before logging in.", { code: "configuration" });
  return assertAllowedGatewayOrigin(parseGatewayOriginValue(value, allowLoopback), allowLoopback);
}

function corporateConfiguredDestination(allowLoopback: boolean): string | undefined {
  if (!gatewayCorporateProfileActive()) return undefined;
  return resolveGatewayCorporateOrigin({ allowLoopback });
}

async function resolveOrigin(ctx: CommandContext, signal: AbortSignal, allowLoopback: boolean): Promise<string | undefined> {
  if (gatewayCorporateProfileActive() || process.env[GATEWAY_ENV_URL]) return configuredOrigin(allowLoopback);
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
  stopDelegationWatch(state);
  stopDelegationHeartbeat(state);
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
  delete state.delegationToken;
  delete state.delegationError;
}

function stopDelegationWatch(state: SessionState): void {
  if (!state.delegationWatch) return;
  clearInterval(state.delegationWatch);
  state.delegationWatch = undefined;
}

function stopDelegationHeartbeat(state: SessionState | undefined): void {
  if (!state?.delegationHeartbeat) return;
  clearInterval(state.delegationHeartbeat);
  state.delegationHeartbeat = undefined;
}

function ensureDelegationHeartbeat(state: SessionState): void {
  if (state.delegationHeartbeat || state.delegated || state.delegationToken) return;
  const timer = setInterval(() => {
    if (!state.credential || state.delegated || state.delegationToken) {
      stopDelegationHeartbeat(state);
      return;
    }
    const pauseFile = process.env.PI_GATEWAY_TEST_HEARTBEAT_PAUSE_FILE;
    if (pauseFile && fs.existsSync(pauseFile)) return;
    renewDelegationGrantsForParent(state.sessionId);
  }, gatewayDelegationHeartbeatMs());
  timer.unref?.();
  state.delegationHeartbeat = timer;
}

function clearDelegatedCredential(state: SessionState): void {
  delete state.credential;
  delete state.reference;
  delete state.origin;
  delete state.account;
  delete state.profile;
  delete state.providers;
  delete state.ephemeral;
  delete state.parentSessionId;
  delete state.delegated;
  state.onDelegationInvalidated?.();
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

function reportError(ctx: CommandContext, error: unknown): void {
  const message = error instanceof GatewayError ? `${error.message} [${error.code}]`
    : error instanceof Error ? error.message
      : "Gateway request failed.";
  ctx.ui.notify(message, "error");
}

function startDelegationWatch(state: SessionState): void {
  if (state.delegationWatch || !state.delegationToken) return;
  const timer = setInterval(() => {
    if (!state.delegationToken) {
      stopDelegationWatch(state);
      return;
    }
    const grant = readDelegationGrant(state.delegationToken);
    if (validateDelegationGrant(grant) === undefined) return;
    stopDelegationWatch(state);
    state.delegationError = DELEGATION_INVALID_MESSAGE;
    clearDelegatedCredential(state);
    invalidateRequests(state);
    state.notify?.("Gateway delegation is no longer valid; delegated access stopped.", "error");
  }, DELEGATION_WATCH_MS);
  timer.unref?.();
  state.delegationWatch = timer;
}

async function validatedDelegationProfile(state: SessionState, vault: GatewayVault): Promise<GatewayCatalogProfile | undefined> {
  const token = state.delegationToken;
  if (!token) return undefined;
  const invalid = (): undefined => {
    state.delegationError = DELEGATION_INVALID_MESSAGE;
    clearDelegatedCredential(state);
    invalidateRequests(state);
    return undefined;
  };
  const liveGrant = (): GatewayDelegationGrant | undefined => {
    const grant = readDelegationGrant(token);
    if (!grant || validateDelegationGrant(grant) !== undefined) return undefined;
    return grant;
  };
  const grant = liveGrant();
  if (!grant) return invalid();
  let rawParent: string | undefined;
  let credential: string | undefined;
  try {
    rawParent = await vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(grant.parentSessionId));
    credential = await vault.read(CREDENTIAL_SERVICE, `credential:${grant.reference.account}`);
  } catch {
    return invalid();
  }
  // Point-of-use check after the vault awaits: revocation, expiry or parent loss discards the read credential.
  const after = liveGrant();
  if (!after || after.tokenHash !== grant.tokenHash || after.parentGeneration !== grant.parentGeneration
    || after.reference.origin !== grant.reference.origin || after.reference.account !== grant.reference.account) {
    return invalid();
  }
  const parentReference = parseProfileReference(rawParent);
  if (!rawParent || !parentReference) return invalid();
  if (parentReference.origin !== after.reference.origin || parentReference.account !== after.reference.account) return invalid();
  if (gatewayProfileReferenceGeneration(rawParent) !== after.parentGeneration) return invalid();
  if (!credential) return invalid();
  state.credential = credential;
  state.reference = { origin: after.reference.origin, account: after.reference.account };
  state.origin = after.reference.origin;
  state.account = after.reference.account;
  state.ephemeral = false;
  state.parentSessionId = after.parentSessionId;
  state.delegated = true;
  state.delegationError = undefined;
  writeGatewaySessionPolicy(state.sessionId);
  startDelegationWatch(state);
  return { origin: after.reference.origin, account: after.reference.account, credential };
}

async function restoreProfile(state: SessionState, vault: GatewayVault): Promise<boolean> {
  if (state.delegationToken) {
    return (await validatedDelegationProfile(state, vault)) !== undefined;
  }
  if (state.credential && (state.reference || state.ephemeral && state.origin)) return true;
  const reference = parseProfileReference(await vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId)));
  if (!reference) return false;
  const credential = await vault.read(CREDENTIAL_SERVICE, `credential:${reference.account}`);
  if (!credential) return false;
  state.credential = credential;
  state.reference = reference;
  state.account = reference.account;
  state.origin = reference.origin;
  state.ephemeral = false;
  writeGatewaySessionPolicy(state.sessionId);
  return true;
}

async function clearStoredProfile(state: SessionState, vault: GatewayVault): Promise<void> {
  const sessionId = state.sessionId;
  const reference = state.reference;
  const ephemeral = state.ephemeral;
  const delegated = state.delegated === true;
  invalidateRequests(state);
  clearSession(state);
  if (delegated) {
    state.delegationError = DELEGATION_INVALID_MESSAGE;
    return;
  }
  revokeDelegationGrantsForParent(sessionId);
  if (ephemeral || !reference) return;
  let failure: unknown;
  try {
    await vault.remove(CREDENTIAL_SERVICE, gatewayProfileAccount(sessionId));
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
    "/gateway fast on|off|status — request the route's priority tier only when the authorized route confirms Fast.",
    "/gateway persist on|off|status — opt in to persistent reasoning (24h deadline, hosted clock) only when the authorized route confirms it.",
    "/gateway controls — show the session's Fast and Persistent state against the selected route capabilities.",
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

interface CorporateProviderPrior {
  config?: unknown;
  native?: unknown;
}

const CORPORATE_PROVIDER_SYMBOL = Symbol.for("pi.gateway.corporateProviderOverrides");
const CORPORATE_ALLOWED_PROVIDERS = new Set([GATEWAY_PROVIDER_ID, "fallback"]);
const VIRTUAL_MODEL_API = "pi-virtual";

function corporateProviderOverrides(): Map<string, CorporateProviderPrior> {
  const holder = globalThis as unknown as Record<symbol, Map<string, CorporateProviderPrior> | undefined>;
  const existing = holder[CORPORATE_PROVIDER_SYMBOL];
  if (existing) return existing;
  const map = new Map<string, CorporateProviderPrior>();
  holder[CORPORATE_PROVIDER_SYMBOL] = map;
  return map;
}

function corporateModelAllowed(model: unknown): boolean {
  if (!model || typeof model !== "object") return true;
  const provider = (model as { provider?: unknown }).provider;
  if (typeof provider !== "string" || !provider) return true;
  return CORPORATE_ALLOWED_PROVIDERS.has(provider);
}

interface DefensiveExtensionApi {
  on?: (...args: unknown[]) => unknown;
  registerProvider?: (...args: unknown[]) => unknown;
  unregisterProvider?: (name: string) => unknown;
}

interface DefensiveModelRegistry {
  getAll?(): readonly { provider?: unknown; id?: unknown; api?: unknown }[];
  getRegisteredProviderConfig?(providerId: string): unknown;
  getRegisteredNativeProvider?(providerId: string): unknown;
}

function registerDefensiveHook(pi: unknown, event: string, handler: (...args: unknown[]) => unknown): boolean {
  try {
    const api = pi as DefensiveExtensionApi | undefined;
    if (!api || typeof api.on !== "function") return false;
    api.on(event, handler);
    return true;
  } catch {
    return false;
  }
}

function restoreCorporateProviderRestriction(pi: unknown): void {
  const api = pi as DefensiveExtensionApi | undefined;
  const overrides = corporateProviderOverrides();
  for (const [providerId, prior] of [...overrides.entries()]) {
    try {
      if (typeof api?.unregisterProvider === "function") api.unregisterProvider(providerId);
      if (typeof api?.registerProvider === "function") {
        if (prior.native !== undefined) api.registerProvider(prior.native);
        else if (prior.config !== undefined) api.registerProvider(providerId, prior.config);
      }
    } catch {
      // A provider whose original registration cannot be restored requires a PI restart to reset.
    }
    overrides.delete(providerId);
  }
}

function applyCorporateProviderRestriction(pi: unknown, registry: unknown): void {
  const api = pi as DefensiveExtensionApi | undefined;
  const reg = registry as DefensiveModelRegistry | undefined;
  if (!api || typeof api.registerProvider !== "function" || !reg || typeof reg.getAll !== "function") return;
  const overrides = corporateProviderOverrides();
  let models: readonly { provider?: unknown; id?: unknown; api?: unknown }[];
  try {
    models = reg.getAll() ?? [];
  } catch {
    return;
  }
  const providerIds = new Set<string>();
  for (const model of models) {
    if (model && typeof model.provider === "string" && model.provider && !CORPORATE_ALLOWED_PROVIDERS.has(model.provider)) {
      providerIds.add(model.provider);
    }
  }
  for (const providerId of providerIds) {
    if (overrides.has(providerId)) continue;
    let priorConfig: unknown;
    let priorNative: unknown;
    try {
      if (typeof reg.getRegisteredProviderConfig === "function") priorConfig = reg.getRegisteredProviderConfig(providerId);
    } catch {
      priorConfig = undefined;
    }
    try {
      if (typeof reg.getRegisteredNativeProvider === "function") priorNative = reg.getRegisteredNativeProvider(providerId);
    } catch {
      priorNative = undefined;
    }
    try {
      api.registerProvider(providerId, { models: [] });
      overrides.set(providerId, {
        ...(priorConfig !== undefined ? { config: priorConfig } : {}),
        ...(priorNative !== undefined ? { native: priorNative } : {}),
      });
    } catch {
      // A provider that cannot be restricted stays listed; blocking hooks still refuse direct routing.
    }
  }
}

export function createGatewayExtension(dependencies: GatewayDependencies) {
  const compatibility = gatewayHostCompatibility(dependencies.hostVersion);
  if (!compatibility.supported) {
    const ledger = dependencies.inference?.ledger ?? createGatewayInferenceLedger();
    const corporate = gatewayCorporateProfileActive();
    const baseMessage = compatibility.message ?? "Gateway connector is incompatible with this PI host.";
    const incompatible = (pi: ExtensionAPI): void => {
      const notify = (rawContext: unknown, message: string, type = "error"): void => {
        try {
          (rawContext as { ui?: { notify?: (text: string, kind?: string) => void } } | undefined)?.ui?.notify?.(message, type);
        } catch {
          // The repair guidance is also emitted on stderr and documented.
        }
      };
      if (!corporate) {
        let warned = false;
        const registered = registerDefensiveHook(pi, "session_start", (_event, rawContext) => {
          if (warned) return;
          warned = true;
          notify(rawContext, baseMessage);
        });
        if (!registered) {
          try { process.stderr.write(`Gateway connector error: ${baseMessage}\n`); } catch { /* no diagnostic channel available */ }
        }
        return;
      }
      const corporateGuidance = `${baseMessage} The corporate Gateway profile is configured, so direct providers stay blocked. Repair: run install.sh (or install.ps1 on Windows) to restore the compatible PI version, then /reload; or an operator can clear the profile with interactive authorization using install.sh --clear-gateway-profile (or install.ps1 -ClearGatewayProfile).`;
      const inputBlocked = registerDefensiveHook(pi, "input", (_event, rawContext) => {
        notify(rawContext, corporateGuidance);
        return { action: "handled" };
      });
      const compactBlocked = registerDefensiveHook(pi, "session_before_compact", (_event, rawContext) => {
        notify(rawContext, corporateGuidance);
        return { cancel: true };
      });
      const shutdownRegistered = registerDefensiveHook(pi, "session_shutdown", () => {
        restoreCorporateProviderRestriction(pi);
      });
      void shutdownRegistered;
      const message = inputBlocked || compactBlocked
        ? corporateGuidance
        : `${corporateGuidance} Blocking hooks are unavailable on this PI host; no prompt or request may run until PI is repaired or the corporate profile is cleared by an operator.`;
      registerDefensiveHook(pi, "session_start", (_event, rawContext) => {
        try {
          applyCorporateProviderRestriction(pi, (rawContext as { modelRegistry?: unknown } | undefined)?.modelRegistry);
        } catch {
          // The blocking hooks still refuse prompts when provider APIs are unavailable.
        }
        notify(rawContext, message);
      });
      try { process.stderr.write(`Gateway connector error: ${message}\n`); } catch { /* no diagnostic channel available */ }
    };
    return Object.assign(incompatible, { inferenceLedger: ledger });
  }
  const factoryDelegationToken = (() => {
    const raw = process.env[GATEWAY_DELEGATION_ENV];
    delete process.env[GATEWAY_DELEGATION_ENV];
    return isValidDelegationToken(raw) ? raw : undefined;
  })();
  const inferenceLedger = dependencies.inference?.ledger ?? createGatewayInferenceLedger();
  const controls = new GatewayControlStore();
  const extension = (pi: ExtensionAPI): void => {
    let session: SessionState | undefined;
    const catalog = new GatewayCatalogStore();
    const allowLoopback = dependencies.allowLoopback ?? false;

    function catalogOrigin(): string | undefined {
      return catalog.current?.profile.origin ?? session?.reference?.origin ?? session?.origin;
    }

    function selectedGatewayModel(ctx: CommandContext | undefined): GatewayCatalogModel | undefined {
      if (!ctx?.model || ctx.model.provider !== GATEWAY_PROVIDER_ID || typeof ctx.model.id !== "string") return undefined;
      return catalog.models().find((entry) => entry.id === ctx.model?.id);
    }

    function selectedRouteIdentity(ctx: CommandContext | undefined): GatewayRouteIdentity | undefined {
      const entry = selectedGatewayModel(ctx);
      const origin = catalogOrigin();
      if (!entry || !origin) return undefined;
      return gatewayRouteIdentity(origin, entry.route);
    }

    function modelBinding(model: unknown): string | undefined {
      if (!model || typeof model !== "object") return undefined;
      const record = model as { provider?: unknown; id?: unknown; route?: unknown };
      const origin = catalogOrigin() ?? "";
      const route = record.route && typeof record.route === "object" && !Array.isArray(record.route)
        ? record.route as Record<string, unknown>
        : undefined;
      if (route && typeof route.route_id === "string" && typeof route.provider === "string"
        && typeof route.operation === "string" && typeof route.model === "string") {
        return JSON.stringify([origin, route.provider, route.operation, route.route_id, route.model]);
      }
      return JSON.stringify([origin, typeof record.provider === "string" ? record.provider : "", typeof record.id === "string" ? record.id : ""]);
    }

    function pruneGatewayControls(): void {
      const snapshot = catalog.current;
      controls.prune((identity) => !!snapshot
        && identity.origin === snapshot.profile.origin
        && snapshot.routes.some((route) => route.provider === identity.provider && route.operation === identity.operation
          && route.route_id === identity.routeId && route.model === identity.model));
    }

    function isProfileActive(profile: GatewayCatalogProfile): boolean {
      const state = session;
      if (!state || state.credential !== profile.credential) return false;
      const origin = state.reference?.origin ?? state.origin;
      const account = state.reference?.account ?? state.account;
      return origin === profile.origin && account === profile.account;
    }

    function selectCorporateGatewayModel(ctx: CommandContext): boolean {
      const registry = ctx.modelRegistry;
      const current = session?.model ?? ctx.model;
      if (corporateModelAllowed(current)) return false;
      if (!registry || typeof registry.getAll !== "function" || typeof pi.setModel !== "function") return false;
      let candidate: unknown;
      try {
        candidate = registry.getAll().find((entry) => entry && entry.provider === GATEWAY_PROVIDER_ID
          && typeof entry.id === "string" && entry.api !== VIRTUAL_MODEL_API);
      } catch {
        candidate = undefined;
      }
      if (!candidate) return false;
      void Promise.resolve(pi.setModel(candidate as never)).catch(() => false);
      return true;
    }

    async function activeProfileFor(state: SessionState): Promise<GatewayCatalogProfile | undefined> {
      try {
        if (state.delegationToken || !state.credential) {
          if (!(await restoreProfile(state, dependencies.vault))) return undefined;
        }
      } catch {
        return undefined;
      }
      const origin = state.reference?.origin ?? state.origin;
      const account = state.reference?.account ?? state.account;
      if (!state.credential || !origin || !account) return undefined;
      if (gatewayCorporateProfileActive()) {
        const expected = configuredOrigin(allowLoopback);
        if (expected !== origin) {
          throw new GatewayError(`The stored Gateway credential belongs to ${origin}; the configured corporate destination is ${expected}. Run /gateway login to authenticate the configured destination.`, { code: "configuration" });
        }
      }
      return { origin, account, credential: state.credential };
    }

    function clientForProfile(profile: GatewayCatalogProfile): GatewayClient {
      const state = session;
      if (!state?.delegationToken) return createClient(profile.origin, profile.credential, dependencies.fetchImpl, allowLoopback);
      return new GatewayClient({
        baseUrl: profile.origin,
        allowLoopback,
        fetchImpl: dependencies.fetchImpl,
        credentials: {
          async resolve() {
            const current = await activeProfileFor(state);
            if (!current || current.origin !== profile.origin || current.account !== profile.account || current.credential !== profile.credential) return "";
            return current.credential;
          },
        },
      });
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
      authenticationError: () => session?.delegationToken && session.delegationError ? session.delegationError : undefined,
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
        controls.clear(state.sessionId);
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
      if (session) {
        session.catalogError = error;
        controls.clear(session.sessionId);
      }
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
      pruneGatewayControls();
      if (gatewayCorporateProfileActive()) selectCorporateGatewayModel(ctx);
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

    let currentContext: CommandContext | undefined;

    function recoveryClaimDirectory(ctx: CommandContext | undefined): string {
      const env = process.env.PI_CODING_AGENT_DIR;
      if (typeof env === "string" && env.trim()) return path.join(env, "gateway-recovery-claims");
      const sessionDir = ctx?.sessionManager.getSessionDir?.();
      if (typeof sessionDir === "string" && sessionDir.trim()) return path.join(path.dirname(sessionDir), "gateway-recovery-claims");
      return path.join(os.homedir(), ".pi", "agent", "gateway-recovery-claims");
    }

    function refreshSessionBranch(ctx: CommandContext): readonly GatewayRecoveryBranchEntry[] | undefined {
      const sm = ctx.sessionManager;
      try {
        const file = typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
        if (typeof file !== "string" || !file || !fs.existsSync(file)) return undefined;
        const entries: GatewayRecoveryBranchEntry[] = [];
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as GatewayRecoveryBranchEntry & { type?: string };
            if (parsed && typeof parsed === "object" && parsed.type !== "session") entries.push(parsed);
          } catch {
            // Ignore a partially written session line.
          }
        }
        if (entries.length === 0) return undefined;
        const byId = new Map<string, GatewayRecoveryBranchEntry>();
        for (const entry of entries) if (typeof entry.id === "string") byId.set(entry.id, entry);
        let leaf: GatewayRecoveryBranchEntry | undefined;
        for (const entry of entries) if (typeof entry.id === "string") leaf = entry;
        if (!leaf) return undefined;
        const branch: GatewayRecoveryBranchEntry[] = [];
        const seen = new Set<string>();
        let cursor: GatewayRecoveryBranchEntry | undefined = leaf;
        while (cursor && typeof cursor.id === "string" && !seen.has(cursor.id)) {
          seen.add(cursor.id);
          branch.unshift(cursor);
          cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
        }
        return branch;
      } catch {
        return undefined;
      }
    }

    const recoveryController = new GatewayRecoveryController({
      clientFor: (profile) => clientForProfile(profile),
      isProfileActive,
      appendEntry: (checkpoint) => {
        try {
          if (typeof pi.appendEntry === "function") pi.appendEntry(GATEWAY_RECOVERY_ENTRY_TYPE, checkpoint);
        } catch {
          // The session may already be replaced or torn down.
        }
      },
      session: () => {
        const ctx = currentContext;
        if (!ctx) return undefined;
        const sm = ctx.sessionManager;
        return { sessionId: sm.getSessionId(), leafId: typeof sm.getLeafId === "function" ? sm.getLeafId() : null };
      },
      ...(dependencies.recovery ? { timing: dependencies.recovery } : {}),
      claimDirectory: () => recoveryClaimDirectory(currentContext),
      refreshBranch: () => {
        const ctx = currentContext;
        return ctx ? refreshSessionBranch(ctx) : undefined;
      },
      status: (text) => { currentContext?.ui.setStatus?.(GATEWAY_RECOVERY_STATUS_KEY, text); },
      notify: (message, type) => { currentContext?.ui.notify(message, type); },
    });

    function recoveryReference(checkpoint: GatewayRecoveryCheckpoint, requestId?: string): string {
      const parts: string[] = [];
      const logical = requestId ?? checkpoint.logicalId;
      if (logical) parts.push(`Request ID: ${logical}.`);
      parts.push(`Idempotency-Key: ${checkpoint.idempotencyKey}.`);
      return ` ${parts.join(" ")}`;
    }

    function recoveryStopMessage(code: string, detail: string, checkpoint: GatewayRecoveryCheckpoint, requestId?: string): string {
      return `Gateway recovery could not safely resume the interrupted request: ${detail} [${code}]. Known history was preserved; continue manually when ready.${recoveryReference(checkpoint, requestId)}`;
    }

    function sendRecoveryNotice(message: string, type: "info" | "warning" | "error" = "warning"): void {
      currentContext?.ui.notify(message, type);
      if (typeof pi.sendMessage === "function") {
        try {
          pi.sendMessage({ customType: GATEWAY_RECOVERY_NOTICE_TYPE, content: message, display: true });
        } catch {
          // The notice is already delivered through the terminal notification.
        }
      }
    }

    function recoveryRouteModel(route: GatewayRecoveryReplayPlan["route"]): GatewayCatalogModel | undefined {
      return catalog.models().find((entry) => entry.route.route_id === route.routeId
        && entry.route.provider === route.provider
        && entry.route.operation === route.operation
        && entry.route.model === route.model);
    }

    async function recoverFromSessionBranch(ctx: CommandContext, state: SessionState): Promise<void> {
      const sm = ctx.sessionManager;
      if (typeof sm.getBranch !== "function") return;
      const branch = refreshSessionBranch(ctx) ?? (sm.getBranch() as readonly GatewayRecoveryBranchEntry[]);
      if (!Array.isArray(branch) || branch.length === 0) return;
      const profile = await activeProfileFor(state);
      if (!profile || session !== state) return;
      const restored = restorePendingRecovery({ branch, profile, sessionId: sm.getSessionId() });
      const checkpoint = restored.checkpoint;
      if (!checkpoint) return;
      if (!isProfileActive(profile)) return;
      recoveryController.restorePending(checkpoint);
      let prepared;
      try {
        prepared = await recoveryController.prepareReplay({ checkpoint, profile, branch, signal: state.controller.signal });
      } catch {
        currentContext?.ui.setStatus?.(GATEWAY_RECOVERY_STATUS_KEY, undefined);
        return;
      }
      currentContext?.ui.setStatus?.(GATEWAY_RECOVERY_STATUS_KEY, undefined);
      if (session !== state || prepared.kind === "cancelled") return;
      if (prepared.kind === "replay") {
        const model = recoveryRouteModel(prepared.plan.route);
        if (!model) {
          recoveryController.discardPreparedReplay();
          sendRecoveryNotice(recoveryStopMessage("recovery_blocked", "the interrupted route is not present in the authorized catalog snapshot", checkpoint, prepared.plan.logicalId), "error");
          return;
        }
        const current = ctx.model;
        const modelMatches = !!current && current.provider === GATEWAY_PROVIDER_ID && current.id === model.id;
        if (!modelMatches && typeof pi.setModel === "function") {
          let selected = false;
          try {
            selected = await pi.setModel(model as never);
          } catch {
            selected = false;
          }
          if (!selected) {
            recoveryController.discardPreparedReplay();
            sendRecoveryNotice(recoveryStopMessage("recovery_blocked", "the interrupted route model could not be selected for the recovery turn", checkpoint, prepared.plan.logicalId), "error");
            return;
          }
        }
        if (session !== state) {
          recoveryController.discardPreparedReplay();
          return;
        }
        if (typeof pi.sendMessage !== "function") {
          recoveryController.discardPreparedReplay();
          return;
        }
        try {
          pi.sendMessage({ customType: GATEWAY_RECOVERY_TRIGGER_TYPE, content: GATEWAY_RECOVERY_TRIGGER_TEXT, display: false }, { triggerTurn: true });
        } catch {
          recoveryController.discardPreparedReplay();
          sendRecoveryNotice(recoveryStopMessage("recovery_blocked", "the recovery turn could not be started", checkpoint, prepared.plan.logicalId), "error");
        }
        return;
      }
      if (prepared.kind === "cancel-pending") {
        recoveryController.markCancelPending({ stepId: checkpoint.stepId, ...(prepared.requestId ? { requestId: prepared.requestId } : {}) });
        currentContext?.ui.setStatus?.(GATEWAY_RECOVERY_STATUS_KEY, "Cancelamento pendente");
        sendRecoveryNotice(`Gateway cancellation is pending; the interrupted request was not resumed and remains pending until the Gateway confirms its final state.${recoveryReference(checkpoint, prepared.requestId)}`, "warning");
        return;
      }
      if (prepared.kind === "not-found") {
        sendRecoveryNotice(recoveryStopMessage("recovery_not_found", "the Gateway has no recovery record for this request; the outcome could not be confirmed", checkpoint), "warning");
        return;
      }
      if (prepared.terminal === true) {
        recoveryController.onTerminal({ stepId: checkpoint.stepId, state: prepared.terminalState ?? "failed" });
        sendRecoveryNotice(recoveryStopMessage(prepared.code, prepared.detail, checkpoint, prepared.requestId), prepared.terminalState === "aborted" ? "warning" : "error");
        return;
      }
      sendRecoveryNotice(recoveryStopMessage(prepared.code, prepared.detail, checkpoint, prepared.requestId), prepared.code === "tool_effect_uncertain" || prepared.code === "replay_claimed" ? "warning" : "error");
    }

    async function scheduleSessionRecovery(ctx: CommandContext, state: SessionState): Promise<void> {
      if (typeof ctx.sessionManager.getBranch !== "function") return;
      await awaitPendingRefresh(state);
      if (session !== state) return;
      try {
        await recoverFromSessionBranch(ctx, state);
      } catch {
        currentContext?.ui.setStatus?.(GATEWAY_RECOVERY_STATUS_KEY, undefined);
      }
    }

    async function cleanupUnauthorized(ctx: CommandContext, state: SessionState, error: unknown): Promise<boolean> {
      if (error instanceof GatewayError && error.code === "unauthorized") {
        const account = state.reference?.account ?? state.account;
        const origin = state.reference?.origin ?? state.origin;
        state.lastAuthFailure = "revoked";
        usageController.reset();
        controls.clear(state.sessionId);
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

    async function issueDelegationForState(state: SessionState): Promise<{ token: string } | undefined> {
      if (state.delegated || state.delegationToken || !state.credential) return undefined;
      let raw: string | undefined;
      try {
        raw = await dependencies.vault.read(CREDENTIAL_SERVICE, gatewayProfileAccount(state.sessionId));
      } catch {
        return undefined;
      }
      const reference = parseProfileReference(raw);
      if (!raw || !reference) return undefined;
      const origin = state.reference?.origin ?? state.origin;
      const account = state.reference?.account ?? state.account;
      if (origin !== reference.origin || account !== reference.account) return undefined;
      let storedCredential: string | undefined;
      try {
        storedCredential = await dependencies.vault.read(CREDENTIAL_SERVICE, `credential:${reference.account}`);
      } catch {
        return undefined;
      }
      if (!storedCredential || storedCredential !== state.credential) return undefined;
      try {
        const issued = issueDelegationGrant({
          parentSessionId: state.sessionId,
          reference,
          parentGeneration: gatewayProfileReferenceGeneration(raw),
        });
        ensureDelegationHeartbeat(state);
        return { token: issued.token };
      } catch {
        return undefined;
      }
    }

    function inheritGatewayPolicy(state: SessionState): void {
      if (readGatewaySessionPolicy(state.sessionId)) return;
      if (!state.parentSessionFile) return;
      if (!gatewayPolicyActive(undefined, state.parentSessionFile)) return;
      writeGatewaySessionPolicy(state.sessionId);
    }

    function sessionInitialState(ctx: CommandContext): SessionState {
      const state: SessionState = { controller: new AbortController(), sessionId: ctx.sessionManager.getSessionId(), profileGeneration: 0 };
      let header: { parentSession?: unknown } | null | undefined;
      try {
        header = ctx.sessionManager.getHeader?.();
      } catch {
        header = undefined;
      }
      if (typeof header?.parentSession === "string" && header.parentSession) state.parentSessionFile = header.parentSession;
      if (factoryDelegationToken) state.delegationToken = factoryDelegationToken;
      state.onDelegationInvalidated = () => usageController.reset();
      return state;
    }

    pi.on("session_start", (_event, rawContext) => {
      usageController.reset();
      session?.controller.abort();
      if (session) controls.clear(session.sessionId);
      catalog.invalidate({ clearSnapshot: true });
      const ctx = rawContext as unknown as CommandContext;
      currentContext = ctx;
      recoveryController.discardPreparedReplay();
      const state = sessionInitialState(ctx);
      state.notify = (message, type) => ctx.ui.notify(message, type);
      if (typeof ctx.ui.setStatus === "function") state.setStatus = (key, text) => ctx.ui.setStatus!(key, text);
      state.model = ctx.model;
      session = state;
      shareRuntimeProvider(ctx);
      inheritGatewayPolicy(state);
      if (gatewayCorporateProfileActive()) {
        applyCorporateProviderRestriction(pi, ctx.modelRegistry);
        selectCorporateGatewayModel(ctx);
      } else {
        restoreCorporateProviderRestriction(pi);
      }
      const brokerEntry: GatewayDelegationBrokerEntry = { issue: () => issueDelegationForState(state) };
      state.brokerEntry = brokerEntry;
      registerDelegationBroker(state.sessionId, brokerEntry);
      if (ctx.modelRegistry?.refresh) {
        state.pendingRefresh = (async () => {
          try {
            const profile = await activeProfileFor(state);
            if (!profile) return;
            await triggerCatalogRefresh(ctx, state, { force: true, signal: state.controller.signal });
          } catch {
            // Resume refresh failures surface on the next explicit command.
          } finally {
            if (gatewayCorporateProfileActive() && session === state) selectCorporateGatewayModel(ctx);
          }
        })();
        if (state.delegationToken) return state.pendingRefresh;
      }
      void scheduleSessionRecovery(ctx, state).catch(() => undefined);
    });

    pi.on("session_shutdown", () => {
      usageController.reset();
      recoveryController.prepareForShutdown();
      const state = session;
      state?.controller.abort();
      if (state) controls.clear(state.sessionId);
      stopDelegationWatch(state);
      stopDelegationHeartbeat(state);
      if (state?.brokerEntry) unregisterDelegationBroker(state.sessionId, state.brokerEntry);
      if (state && !state.delegated && !state.delegationToken) revokeDelegationGrantsForParent(state.sessionId);
      if (state?.delegationToken) {
        delete process.env[GATEWAY_DELEGATION_ENV];
        clearDelegatedCredential(state);
      }
      delete process.env[GATEWAY_DELEGATION_ENV];
      if (boundRuntime) {
        const slots = runtimeProviderSlots();
        if (slots.get(boundRuntime)?.provider === provider) slots.delete(boundRuntime);
        boundRuntime = undefined;
      }
      restoreCorporateProviderRestriction(pi);
      catalog.invalidate({ clearSnapshot: true });
      session = undefined;
      currentContext = undefined;
    });

    pi.on("session_tree", (_event, rawContext) => {
      const ctx = rawContext as unknown as CommandContext;
      currentContext = ctx;
      recoveryController.discardPreparedReplay();
      const state = session;
      if (state) void scheduleSessionRecovery(ctx, state).catch(() => undefined);
    });

    pi.on("model_select", (event, rawContext) => {
      const ctx = rawContext as unknown as CommandContext;
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? session?.sessionId;
      if (!sessionId) return;
      const payload = event as { previousModel?: unknown; model?: unknown } | undefined;
      if (modelBinding(payload?.previousModel) !== modelBinding(payload?.model)) controls.clear(sessionId);
    });

    pi.on("turn_end", () => {
      const latest = inferenceLedger.latest();
      if (latest && latest.status === "completed") recoveryController.completeStep(latest.stepId);
    });

    pi.on("context", (event) => {
      const messages = (event as unknown as { messages?: readonly unknown[] }).messages;
      if (!Array.isArray(messages)) return;
      const filtered = messages.filter((message) => {
        if (!message || typeof message !== "object") return true;
        const record = message as { role?: unknown; customType?: unknown };
        return !(record.role === "custom" && typeof record.customType === "string" && record.customType.startsWith("gateway-recovery-"));
      });
      if (filtered.length === messages.length) return;
      return { messages: filtered as never };
    });

    pi.on("model_select", async (event, rawContext) => {
      const state = session;
      if (state) state.model = event.model;
      if (gatewayCorporateProfileActive() && !corporateModelAllowed(event.model)) {
        const ctx = rawContext as unknown as CommandContext;
        ctx?.ui?.notify?.("Gateway access is configured; direct providers stay unused. Select an authorized Gateway route or run /gateway login.", "error");
        if (ctx) selectCorporateGatewayModel(ctx);
      }
      await usageController.onModelSelect(event.model);
    });

    pi.on("input", (_event, rawContext) => {
      if (!gatewayCorporateProfileActive()) return { action: "continue" as const };
      const ctx = rawContext as unknown as CommandContext;
      const model = ctx.model ?? session?.model;
      if (corporateModelAllowed(model)) return { action: "continue" as const };
      let destination = "";
      try {
        destination = gatewayDestinationLabel(configuredOrigin(allowLoopback));
      } catch {
        destination = "";
      }
      const suffix = destination ? ` for ${destination}` : "";
      const corporateState = readGatewayCorporateProfile();
      const repair = corporateState.status === "invalid" ? ` The corporate Gateway profile is invalid: ${corporateState.reason}. ${gatewayCorporateProfileRepairGuidance()}` : "";
      ctx.ui.notify(`Gateway access is configured${suffix}; direct providers stay unused. Run /gateway login or /gateway refresh, then select an authorized Gateway route.${repair}`, "error");
      return { action: "handled" as const };
    });

    pi.on("session_before_compact", (_event, rawContext) => {
      if (!gatewayCorporateProfileActive()) return undefined;
      const ctx = rawContext as unknown as CommandContext;
      const model = ctx.model ?? session?.model;
      if (corporateModelAllowed(model)) return undefined;
      const corporateState = readGatewayCorporateProfile();
      const repair = corporateState.status === "invalid" ? ` The corporate Gateway profile is invalid: ${corporateState.reason}. ${gatewayCorporateProfileRepairGuidance()}` : "";
      ctx.ui.notify(`Gateway access is configured; compaction was cancelled because the selected provider is not an authorized Gateway route. Run /gateway login or /gateway refresh, then select an authorized Gateway route.${repair}`, "warning");
      return { cancel: true };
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
      onCatalogChange: () => pruneGatewayControls(),
      authenticationError: () => session?.delegationError,
      revalidateProfile: async (profile: GatewayCatalogProfile): Promise<boolean> => {
        const state = session;
        if (!state) return false;
        if (!state.delegationToken) return true;
        const current = await activeProfileFor(state);
        return !!current && current.origin === profile.origin && current.account === profile.account && current.credential === profile.credential;
      },
      inference: {
        ledger: inferenceLedger,
        controls: {
          resolve: (identity: GatewayRouteIdentity) => controls.resolve(session?.sessionId ?? currentContext?.sessionManager.getSessionId() ?? "", identity),
        },
        session: () => session
          ? {
            sessionId: session.sessionId,
            ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
            ...(session.delegated ? { delegated: true } : {}),
          }
          : undefined,
        recovery: recoveryController,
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
        currentContext = ctx;
        const state = session ?? sessionInitialState(ctx);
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
            corporateConfiguredDestination(allowLoopback);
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
              controls.clear(state.sessionId);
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
              controls.clear(state.sessionId);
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
            revokeDelegationGrantsForParent(state.sessionId);
            writeGatewaySessionPolicy(state.sessionId);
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
            controls.clear(state.sessionId);
            const previousAccount = state.reference?.account ?? state.account;
            const previousOrigin = state.reference?.origin ?? state.origin;
            catalog.invalidate({ clearSnapshot: true, account: previousAccount, origin: previousOrigin });
            await clearStoredProfile(state, dependencies.vault);
            clearGatewaySessionPolicy(state.sessionId);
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
            corporateConfiguredDestination(allowLoopback);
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
            corporateConfiguredDestination(allowLoopback);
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
            corporateConfiguredDestination(allowLoopback);
            await awaitPendingRefresh(state);
            if (session !== state) return;
            startGeneration = state.profileGeneration;
            if (!await restoreProfile(state, dependencies.vault)) {
              const delegationDenied = Boolean(state.delegationToken && state.delegationError);
              if (session !== state || (state.profileGeneration !== startGeneration && !delegationDenied)) return;
              if (state.ephemeral && state.credential) {
                state.origin = state.origin ?? configuredOrigin(allowLoopback);
              } else {
                if (state.delegationError) throw new GatewayError(state.delegationError, { code: "authentication" });
                const revoked = state.lastAuthFailure === "revoked";
                if (revoked) throw new GatewayError(describeGatewayRevokedStatus(), { code: "unauthorized" });
                throw new GatewayError("Configure a Gateway device credential with /gateway login.", { code: "authentication" });
              }
            }
            if (session !== state || state.profileGeneration !== startGeneration) return;
            const active = await activeProfileFor(state);
            if (session !== state || state.profileGeneration !== startGeneration) return;
            if (!active) throw new GatewayError(state.delegationError ?? "Configure a Gateway device credential with /gateway login.", { code: "authentication" });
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
            } else if (session !== state || (state.profileGeneration !== startGeneration && !(state.delegationToken && state.delegationError))) {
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
        if (command === "fast" || command === "persist") {
          const action = (option ?? "").toLowerCase();
          const sessionId = state.sessionId;
          const selected = selectedGatewayModel(ctx);
          const identity = selectedRouteIdentity(ctx);
          const label = command === "fast" ? "Fast" : "Persistent";
          const current = identity ? controls.resolve(sessionId, identity) : GATEWAY_CONTROLS_OFF;
          if (action === "" || action === "status") {
            const stateText = command === "fast" ? (current.fast ? "on" : "off") : (current.persistent ? "on" : "off");
            const capability = !selected
              ? "select an authorized Gateway model to see route capability"
              : command === "fast"
                ? selected.route.fast ? "confirmed by the selected route" : "not confirmed by the selected route"
                : selected.route.persistent && selected.api === "openai-responses"
                  ? "confirmed by the selected route"
                  : "not confirmed by the selected route";
            ctx.ui.notify(`${label} ${stateText} for this Gateway session; ${capability}.`, "info");
            return;
          }
          if (action === "ultra" && command === "fast") {
            ctx.ui.notify("Ultrafast is not confirmed by the authorized route; Gateway Fast requests only the route's priority tier.", "warning");
            return;
          }
          if (action !== "on" && action !== "off") {
            ctx.ui.notify(`Use /gateway ${command} on | off | status.`, "warning");
            return;
          }
          if (action === "on") {
            if (!selected || !identity) {
              ctx.ui.notify(`${label} requires a selected authorized Gateway model.`, "error");
              return;
            }
            const denial = evaluateGatewayRouteControls({
              route: selected.route,
              api: selected.api,
              controls: command === "fast" ? { fast: true, persistent: false } : { fast: false, persistent: true },
            });
            if (denial) {
              ctx.ui.notify(denial.reason, "error");
              return;
            }
            if (command === "fast") controls.setFast(sessionId, identity, true);
            else controls.setPersistent(sessionId, identity, true);
            ctx.ui.notify(
              command === "fast"
                ? `Fast enabled for this Gateway session on route "${selected.route.route_id}"; Persistent reasoning was turned off. Priority applies only while the selected route confirms Fast.`
                : `Persistent reasoning enabled for this Gateway session on route "${selected.route.route_id}": deadline 24h, hosted clock, reasoning effort omitted; Fast mode was turned off. Background response storage stays off.`,
              "warning",
            );
            return;
          }
          if (identity) {
            if (command === "fast") controls.setFast(sessionId, identity, false);
            else controls.setPersistent(sessionId, identity, false);
          } else {
            controls.clear(sessionId);
          }
          ctx.ui.notify(`${label} disabled for this Gateway session; the next request uses the route's standard controls.`, "info");
          return;
        }
        if (command === "controls") {
          const sessionId = state.sessionId;
          const selected = selectedGatewayModel(ctx);
          const identity = selectedRouteIdentity(ctx);
          const current = identity ? controls.resolve(sessionId, identity) : GATEWAY_CONTROLS_OFF;
          if (!selected || !identity) {
            ctx.ui.notify(`Gateway controls: fast=${current.fast ? "on" : "off"}, persistent=${current.persistent ? "on" : "off"}; select an authorized Gateway model to see route capabilities.`, "info");
            return;
          }
          ctx.ui.notify(`Gateway controls: fast=${current.fast ? "on" : "off"} (route fast=${String(selected.route.fast)}), persistent=${current.persistent ? "on" : "off"} (route persistent=${String(selected.route.persistent)}), thinking efforts confirmed: ${selected.route.efforts.join(", ") || "none"}.`, "info");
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
