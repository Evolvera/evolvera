import { GatewayError, type GatewayClient } from "./client.js";
import type { GatewayCatalogProfile, GatewayCatalogStore } from "./catalog.js";
import type { GatewayInferenceLedger, GatewayInferenceRecord } from "./inference-state.js";
import {
  buildGatewayUsageView,
  GATEWAY_USAGE_REFRESH_DELAY_MS,
  type GatewayUsageView,
} from "./usage-view.js";

export { GATEWAY_USAGE_STATUS_KEY, GATEWAY_USAGE_FOOTER_MAX_COLUMNS, GATEWAY_USAGE_REFRESH_DELAY_MS, buildGatewayUsageView } from "./usage-view.js";
export type { GatewayUsageView, GatewayUsageQuantity, GatewayQuotaPresentation } from "./usage-view.js";

export interface GatewayUsageHost {
  readonly catalog: GatewayCatalogStore;
  readonly ledger: GatewayInferenceLedger;
  activeProfile(): Promise<GatewayCatalogProfile | undefined>;
  isProfileActive(profile: GatewayCatalogProfile): boolean;
  clientFor(profile: GatewayCatalogProfile): GatewayClient;
  onUnauthorized(error: GatewayError, profile: GatewayCatalogProfile): Promise<void>;
  authenticationError?(): string | undefined;
  setFooter(text: string | undefined): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  signal(): AbortSignal | undefined;
  profileGeneration(): number;
  activeRouteId?(): string | undefined;
  now?(): number;
}

export function resolveGatewayRouteIdFromModel(model: unknown, catalog: GatewayCatalogStore): string | undefined {
  if (!model || typeof model !== "object") return undefined;
  const record = model as { route?: { route_id?: unknown }; id?: unknown };
  const routes = catalog.current?.routes ?? [];
  const routeId = record.route?.route_id;
  if (typeof routeId === "string" && routes.some((entry) => entry.route_id === routeId)) {
    return routeId;
  }
  if (typeof record.id === "string") {
    const entry = catalog.models().find((candidate) => candidate.id === record.id);
    if (entry) return entry.route.route_id;
  }
  return undefined;
}

const GATEWAY_USAGE_TERMINAL_STATUSES = new Set(["completed", "error", "aborted"]);

export class GatewayUsageController {
  private generation = 0;
  private controller?: AbortController;
  private profile?: GatewayCatalogProfile;
  private routeId?: string;
  private activated = false;
  private view?: GatewayUsageView;
  private timer?: ReturnType<typeof setTimeout>;
  private footerShown = false;
  private readonly terminalStates = new Map<string, string>();

  constructor(private readonly host: GatewayUsageHost) {
    host.ledger.onChange((record) => this.onLedgerRecord(record));
  }

  reset(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.profile = undefined;
    this.routeId = undefined;
    this.view = undefined;
    this.activated = false;
    this.terminalStates.clear();
    this.publishFooter(undefined);
  }

  async requestUsage(options: { routeId?: string } = {}): Promise<GatewayUsageView> {
    const generation = this.generation;
    const profileGeneration = this.host.profileGeneration();
    const profile = await this.host.activeProfile();
    const authenticationError = profile ? undefined : this.host.authenticationError?.();
    if (authenticationError) throw new GatewayError(authenticationError, { code: "authentication" });
    if (generation !== this.generation || profileGeneration !== this.host.profileGeneration()) {
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    if (!profile) {
      throw new GatewayError(this.host.authenticationError?.() ?? "Configure a Gateway device credential with /gateway login.", { code: "authentication" });
    }
    if (!this.host.isProfileActive(profile)) {
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    const catalog = this.host.catalog.current;
    if (!catalog) {
      throw new GatewayError("Gateway catalog is not loaded; run /gateway refresh before /gateway usage.", { code: "configuration" });
    }
    const routeId = options.routeId ?? this.host.activeRouteId?.() ?? this.routeId;
    if (!routeId) {
      throw new GatewayError("Select a Gateway model or pass an authorized route ID: /gateway usage <route_id>.", { code: "invalid_request" });
    }
    if (!catalog.routes.some((route) => route.route_id === routeId)) {
      throw new GatewayError("Gateway route is not authorized by the current catalog.", { code: "invalid_request" });
    }
    return this.fetchAndPublish(profile, routeId, true);
  }

  async onModelSelect(model: unknown): Promise<void> {
    if (!this.activated) return;
    const routeId = resolveGatewayRouteIdFromModel(model, this.host.catalog);
    if (!routeId) {
      this.clearDisplay();
      return;
    }
    if (routeId === this.routeId && this.view) return;
    try {
      await this.refreshForRoute(routeId);
    } catch {
      // Background refresh failures update the footer state; explicit commands report them.
    }
  }

  async onCatalogRefresh(): Promise<void> {
    if (!this.activated) return;
    const catalog = this.host.catalog.current;
    const routeId = this.routeId ?? this.host.activeRouteId?.();
    if (!routeId) return;
    if (!catalog || !catalog.routes.some((route) => route.route_id === routeId)) {
      this.clearDisplay();
      return;
    }
    try {
      await this.refreshForRoute(routeId);
    } catch {
      // Background refresh failures update the footer state; explicit commands report them.
    }
  }

  private async refreshForRoute(routeId: string): Promise<GatewayUsageView> {
    const generation = this.generation;
    const profileGeneration = this.host.profileGeneration();
    let profile = this.profile;
    if (!profile) {
      profile = await this.host.activeProfile();
      const authenticationError = profile ? undefined : this.host.authenticationError?.();
      if (authenticationError) throw new GatewayError(authenticationError, { code: "authentication" });
      if (generation !== this.generation || profileGeneration !== this.host.profileGeneration()) {
        throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
      }
    }
    if (!profile) {
      throw new GatewayError(this.host.authenticationError?.() ?? "Configure a Gateway device credential with /gateway login.", { code: "authentication" });
    }
    if (!this.host.isProfileActive(profile)) {
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    const catalog = this.host.catalog.current;
    if (!catalog || !catalog.routes.some((route) => route.route_id === routeId)) {
      this.clearDisplay();
      throw new GatewayError("Gateway route is not authorized by the current catalog.", { code: "invalid_request" });
    }
    return this.fetchAndPublish(profile, routeId, false);
  }

  private isCurrent(profile: GatewayCatalogProfile, generation: number, profileGeneration: number): boolean {
    return generation === this.generation
      && profileGeneration === this.host.profileGeneration()
      && this.host.isProfileActive(profile);
  }

  private async fetchAndPublish(profile: GatewayCatalogProfile, routeId: string, notifyDetail: boolean): Promise<GatewayUsageView> {
    const generation = ++this.generation;
    const profileGeneration = this.host.profileGeneration();
    this.controller?.abort();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const local = new AbortController();
    this.controller = local;
    this.activated = true;
    const hostSignal = this.host.signal();
    const signal = hostSignal ? AbortSignal.any([local.signal, hostSignal]) : local.signal;
    let result: Awaited<ReturnType<GatewayClient["readUsage"]>>;
    try {
      result = await this.host.clientFor(profile).readUsage(routeId, signal);
    } catch (error) {
      if (!this.isCurrent(profile, generation, profileGeneration)) {
        throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
      }
      const gatewayError = error instanceof GatewayError
        ? error
        : new GatewayError(error instanceof Error && error.message ? error.message : "Gateway usage request failed.", { code: "network", cause: error });
      if (gatewayError.code === "cancelled") throw gatewayError;
      await this.handleFailure(gatewayError, profile, notifyDetail, generation, profileGeneration);
      throw gatewayError;
    }
    if (!this.isCurrent(profile, generation, profileGeneration)) {
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    const data = result.value;
    if (!data) throw new GatewayError("Gateway usage response was empty.", { code: "invalid_contract" });
    if (data.route_id !== undefined && data.route_id !== routeId) {
      throw new GatewayError("Gateway usage response route mismatch.", { code: "invalid_contract" });
    }
    const catalog = this.host.catalog.current;
    if (!catalog || !catalog.routes.some((route) => route.route_id === routeId)) {
      this.clearDisplay();
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    if (!this.isCurrent(profile, generation, profileGeneration)) {
      throw new GatewayError("Gateway usage result is stale.", { code: "cancelled" });
    }
    const view = buildGatewayUsageView(data, { routeId, now: this.host.now?.() ?? Date.now() });
    this.profile = profile;
    this.routeId = routeId;
    this.view = view;
    this.publishFooter(view.footer);
    if (notifyDetail) this.host.notify(view.detail, "info");
    return view;
  }

  private async handleFailure(error: GatewayError, profile: GatewayCatalogProfile, notifyDetail: boolean, generation: number, profileGeneration: number): Promise<void> {
    if (error.code === "unauthorized") {
      if (!notifyDetail && this.isCurrent(profile, generation, profileGeneration)) {
        await this.host.onUnauthorized(error, profile);
      }
      return;
    }
    if (error.code === "forbidden") {
      this.markFailure("GW access denied");
      return;
    }
    if (error.code === "network" || error.code === "timeout" || error.code === "unavailable") {
      this.markFailure("GW offline");
      return;
    }
    if (!notifyDetail) this.markFailure("GW error");
  }

  private markFailure(text: string): void {
    this.view = undefined;
    if (this.activated) this.publishFooter(text);
  }

  private clearDisplay(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.routeId = undefined;
    this.view = undefined;
    this.publishFooter(undefined);
  }

  private publishFooter(text: string | undefined): void {
    if (text === undefined) {
      if (!this.footerShown) return;
      this.footerShown = false;
      this.host.setFooter(undefined);
      return;
    }
    this.footerShown = true;
    this.host.setFooter(text);
  }

  private onLedgerRecord(record: GatewayInferenceRecord): void {
    if (!GATEWAY_USAGE_TERMINAL_STATUSES.has(record.status)) return;
    const previous = this.terminalStates.get(record.id);
    if (previous === record.status) return;
    this.terminalStates.set(record.id, record.status);
    if (this.terminalStates.size > 256) this.terminalStates.clear();
    if (!this.activated || !this.profile || !this.routeId) return;
    if (!record.account || record.account !== this.profile.account) return;
    if (record.route.routeId !== this.routeId) return;
    if (this.timer) clearTimeout(this.timer);
    const timer = setTimeout(() => {
      this.timer = undefined;
      const routeId = this.routeId;
      if (!routeId) return;
      void this.refreshForRoute(routeId).catch(() => undefined);
    }, GATEWAY_USAGE_REFRESH_DELAY_MS);
    timer.unref?.();
    this.timer = timer;
  }
}
