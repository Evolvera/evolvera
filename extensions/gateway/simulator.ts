import { createHash } from "node:crypto";
import { GatewayError } from "./client.js";
import { GATEWAY_API_PREFIX, SYNTHETIC_PROFILE, type GatewayProvider, type GatewayRoute } from "./contract.js";
import {
  createGatewayRecoverySimulator,
  type GatewaySimulatorRecoveryControl,
  type GatewaySimulatorRecoveryInput,
} from "./recovery-simulator.js";

export interface GatewaySimulatorRequest {
  method: string;
  path: string;
  requestId: string | null;
  idempotencyKey: string | null;
  routeId: string | null;
  authorization: string | null;
  hasAuthorization: boolean;
  hasBody: boolean;
  ifNoneMatch: string | null;
  status: number;
}

export interface GatewaySimulatorProviderInput {
  id: string;
  name?: string;
  health: string;
  operations: string[];
}

export interface GatewaySimulatorAccount {
  credential: string;
  profile?: Record<string, unknown>;
  provider?: { id: string; health: string; operations: string[] };
  providers?: readonly GatewaySimulatorProviderInput[];
  routes?: readonly GatewayRoute[];
  revision?: string;
}

export interface GatewaySimulatorCatalogPatch {
  revision?: string;
  providers?: readonly GatewaySimulatorProviderInput[];
  routes?: readonly GatewayRoute[];
}

export interface GatewaySimulatorInferenceCall {
  provider: string;
  operation: string;
  routeId: string | null;
  idempotencyKey: string | null;
  requestId: string | null;
  authorization: string | null;
  accept: string | null;
  body: unknown;
  rawBody: string;
}

export type GatewaySimulatorInferenceHandler = (call: GatewaySimulatorInferenceCall) => Response | Promise<Response> | undefined;

export interface GatewaySimulator {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  requests(): readonly GatewaySimulatorRequest[];
  inferenceRequests(): readonly GatewaySimulatorInferenceCall[];
  setInference(handler: GatewaySimulatorInferenceHandler | undefined): void;
  revoke(credential?: string): void;
  setCatalog(credential: string | undefined, patch: GatewaySimulatorCatalogPatch): void;
  catalog(credential: string | undefined): { revision: string; providers: readonly GatewayProvider[]; routes: readonly GatewayRoute[] } | undefined;
  recovery: GatewaySimulatorRecoveryControl;
}

export interface GatewaySimulatorOptions {
  deviceCredential?: string;
  profile?: Record<string, unknown>;
  provider?: { id: string; health: string; operations: string[] };
  routes?: readonly GatewayRoute[];
  accounts?: readonly GatewaySimulatorAccount[];
  pageSize?: number;
  revision?: string;
  inference?: GatewaySimulatorInferenceHandler;
  recovery?: readonly GatewaySimulatorRecoveryInput[];
}

interface SimulatorState {
  credential: string | undefined;
  profile: Record<string, unknown>;
  providers: GatewayProvider[];
  routes: GatewayRoute[];
  revision: string;
}

const syntheticRoute: GatewayRoute = {
  route_id: "synthetic-route",
  provider: "synthetic-provider",
  model: "synthetic-model",
  operation: "chat",
  context: 8_192,
  max_output: 1_024,
  input: ["text"],
  efforts: ["low", "medium"],
  fast: false,
  persistent: false,
};

const defaultProvider: GatewayProvider = { id: "synthetic-provider", health: "healthy", operations: ["chat"] };

function syntheticRoutesFor(provider: GatewayProvider): GatewayRoute[] {
  return provider.operations.map((operation) => ({
    ...syntheticRoute,
    route_id: `route-${provider.id}-${operation}`,
    provider: provider.id,
    model: `model-${provider.id}`,
    operation,
  }));
}

function providerFromInput(provider: GatewaySimulatorProviderInput): GatewayProvider {
  return { id: provider.id, health: provider.health, operations: [...provider.operations], ...(provider.name ? { name: provider.name } : {}) };
}

function providersFromRoutes(routes: readonly GatewayRoute[]): GatewayProvider[] {
  const grouped = new Map<string, Set<string>>();
  for (const route of routes) {
    const operations = grouped.get(route.provider) ?? new Set<string>();
    operations.add(route.operation);
    grouped.set(route.provider, operations);
  }
  return [...grouped.entries()].map(([id, operations]) => ({ id, health: "healthy", operations: [...operations] }));
}

function buildState(
  options: GatewaySimulatorOptions,
  account: GatewaySimulatorAccount | undefined,
): SimulatorState {
  const declaredProviders = account?.providers?.map(providerFromInput)
    ?? (account?.provider ? [{ id: account.provider.id, health: account.provider.health, operations: [...account.provider.operations] }] : undefined);
  const routes = account?.routes ? [...account.routes] : account
    ? (declaredProviders ? declaredProviders.flatMap(syntheticRoutesFor) : [...syntheticRoutes()])
    : (options.routes ? [...options.routes] : (options.provider ? syntheticRoutesFor({ id: options.provider.id, health: options.provider.health, operations: [...options.provider.operations] }) : [syntheticRoute]));
  const providers = declaredProviders
    ?? (account ? providersFromRoutes(routes) : (options.provider ? [{ id: options.provider.id, health: options.provider.health, operations: [...options.provider.operations] }] : [defaultProvider]));
  return {
    credential: account?.credential ?? options.deviceCredential,
    profile: account?.profile ?? options.profile ?? SYNTHETIC_PROFILE.profile,
    providers,
    routes,
    revision: account?.revision ?? options.revision ?? "synthetic-revision",
  };
}

function syntheticRoutes(): GatewayRoute[] {
  return [{ ...syntheticRoute }];
}

function encodeCursor(revision: string, offset: number): string {
  return Buffer.from(JSON.stringify({ r: revision, o: offset })).toString("base64url");
}

type CursorPage<T> = { items: T[]; nextCursor: string | null } | "stale" | "invalid";

function paginate<T>(items: readonly T[], cursor: string | undefined, revision: string, pageSize: number): CursorPage<T> {
  let offset = 0;
  if (cursor !== undefined) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { r?: unknown; o?: unknown };
      if (decoded.r !== revision) return "stale";
      if (typeof decoded.o !== "number" || !Number.isSafeInteger(decoded.o) || decoded.o < 0) return "invalid";
      offset = decoded.o;
    } catch {
      return "invalid";
    }
  }
  const page = items.slice(offset, offset + pageSize);
  const nextCursor = offset + pageSize < items.length ? encodeCursor(revision, offset + pageSize) : null;
  return { items: page, nextCursor };
}

function representationEtag(endpoint: string, principal: string, revision: string, body: unknown): string {
  const digest = createHash("sha256").update(`${endpoint}:${principal}:${revision}:${JSON.stringify(body)}`).digest("hex");
  return `"${digest}"`;
}

export function createGatewaySimulator(options: GatewaySimulatorOptions = {}): GatewaySimulator {
  const calls: GatewaySimulatorRequest[] = [];
  const inferenceCalls: GatewaySimulatorInferenceCall[] = [];
  let inferenceHandler: GatewaySimulatorInferenceHandler | undefined = options.inference;
  const recovery = createGatewayRecoverySimulator(options.recovery ?? []);
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? 100));
  const configuredAccounts: GatewaySimulatorAccount[] = options.accounts
    ? [...options.accounts]
    : (options.deviceCredential ? [{
      credential: options.deviceCredential,
      profile: options.profile,
      provider: options.provider,
      routes: options.routes,
      revision: options.revision,
    }] : []);
  const accounts = configuredAccounts.map((account) => buildState(options, account));
  const anonymous = accounts.length ? undefined : buildState(options, undefined);
  const states = accounts.length ? accounts : [anonymous!];
  const revokedAll = { value: false };
  const revoked = new Set<string>();

  function authenticate(header: string | null): SimulatorState | undefined {
    if (!accounts.length) {
      if (revokedAll.value) return undefined;
      if (!header?.startsWith("Bearer ")) return anonymous;
      const token = header.slice("Bearer ".length);
      if (revoked.has(token)) return undefined;
      return states.find((state) => state.credential === token) ?? anonymous;
    }
    if (!header?.startsWith("Bearer ")) return undefined;
    const token = header.slice("Bearer ".length);
    if (revokedAll.value || revoked.has(token)) return undefined;
    return states.find((state) => state.credential === token);
  }

  function principalOf(state: SimulatorState): string {
    return createHash("sha256").update(JSON.stringify(state.profile)).digest("hex").slice(0, 32);
  }

  function catalogResponse(state: SimulatorState, pathname: string, url: URL, ifNoneMatch: string | null): Response {
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const endpoint = pathname === `${GATEWAY_API_PREFIX}/providers` ? "providers" : "models";
    const source = endpoint === "providers" ? state.providers : state.routes;
    const page = paginate(source, cursor, state.revision, pageSize);
    if (page === "stale") {
      return Response.json({ error: "catalog_cursor_stale", next_action: "Restart pagination from the first page." }, { status: 409 });
    }
    if (page === "invalid") return Response.json({ error: "invalid_cursor" }, { status: 400 });
    const body = endpoint === "providers"
      ? { revision: state.revision, providers: page.items, next_cursor: page.nextCursor }
      : { revision: state.revision, items: page.items, next_cursor: page.nextCursor };
    const etag = representationEtag(pathname, principalOf(state), state.revision, body);
    const headers = { etag, "cache-control": "private, no-cache" };
    if (!cursor && ifNoneMatch === etag) return new Response(null, { status: 304, headers });
    return Response.json(body, { headers });
  }

  return {
    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      const authorization = headers.get("authorization");
      const ifNoneMatch = headers.get("if-none-match");
      const method = init.method ?? "GET";
      const rawBody = typeof init.body === "string"
        ? init.body
        : init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
      const record: GatewaySimulatorRequest = {
        method,
        path: `${url.pathname}${url.search}`,
        requestId: headers.get("x-request-id"),
        idempotencyKey: headers.get("idempotency-key"),
        routeId: headers.get("x-gateway-route"),
        authorization,
        hasAuthorization: headers.has("authorization"),
        hasBody: init.body !== undefined,
        ifNoneMatch,
        status: 0,
      };
      calls.push(record);
      const finish = (response: Response): Response => {
        record.status = response.status;
        return response;
      };
      if (url.origin !== "https://gateway.synthetic.invalid" || !url.pathname.startsWith(`${GATEWAY_API_PREFIX}/`)) {
        throw new GatewayError("Synthetic Gateway rejected an unexpected destination.", { code: "configuration" });
      }
      const state = authenticate(authorization);
      if (!state) {
        return finish(Response.json({ error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false } }, { status: 401 }));
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/me` && method === "GET") {
        return finish(Response.json(state.profile, { headers: { "content-type": "application/json" } }));
      }
      if (url.pathname.startsWith(`${GATEWAY_API_PREFIX}/requests/`) || url.pathname.startsWith(`${GATEWAY_API_PREFIX}/jobs/`)) {
        const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
        const handled = recovery.handle({
          method,
          pathname: url.pathname,
          query: url.searchParams,
          headers,
          rawBody,
          ...(token ? { token } : {}),
        });
        if (handled) return finish(handled);
        return finish(Response.json({ error: "not_found", message: "Synthetic recovery route not found.", retryable: false }, { status: 404 }));
      }
      if ((url.pathname === `${GATEWAY_API_PREFIX}/providers` || url.pathname === `${GATEWAY_API_PREFIX}/models`) && method === "GET") {
        return finish(catalogResponse(state, url.pathname, url, ifNoneMatch));
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/me/usage` && method === "GET") {
        return finish(Response.json({ available_usd: "0.00", binding_rule: "synthetic", pending_usd: "0.00", official_quota: "0.00" }));
      }
      if (url.pathname.startsWith(`${GATEWAY_API_PREFIX}/inference/`) && method === "POST") {
        if (!headers.has("x-gateway-route") || !headers.has("idempotency-key")) {
          return finish(Response.json({ error: { code: "invalid_request", message: "Synthetic request headers are incomplete.", retryable: false } }, { status: 422 }));
        }
        const segments = url.pathname.slice(`${GATEWAY_API_PREFIX}/inference/`.length).split("/");
        const provider = decodeURIComponent(segments[0] ?? "");
        const operation = decodeURIComponent(segments.slice(1).join("/"));
        let body: unknown;
        try { body = rawBody ? JSON.parse(rawBody) : undefined; } catch { body = undefined; }
        const inferenceCall: GatewaySimulatorInferenceCall = {
          provider,
          operation,
          routeId: headers.get("x-gateway-route"),
          idempotencyKey: headers.get("idempotency-key"),
          requestId: headers.get("x-request-id"),
          authorization,
          accept: headers.get("accept"),
          body,
          rawBody,
        };
        inferenceCalls.push(inferenceCall);
        if (inferenceHandler) {
          const scripted = await inferenceHandler(inferenceCall);
          if (scripted) return finish(scripted);
        }
        if (headers.get("accept") === "text/event-stream") {
          return finish(new Response('data: {"type":"message","content":"synthetic"}\n\n', { headers: { "content-type": "text/event-stream" } }));
        }
        return finish(Response.json({ result: "synthetic" }));
      }
      return finish(Response.json({ error: { code: "not_found", message: "Synthetic route not found.", retryable: false } }, { status: 404 }));
    },
    requests() {
      return calls.map((call) => ({ ...call }));
    },
    inferenceRequests() {
      return inferenceCalls.map((call) => ({ ...call }));
    },
    setInference(handler) {
      inferenceHandler = handler;
    },
    revoke(credential?: string) {
      if (credential) revoked.add(credential);
      else revokedAll.value = true;
    },
    setCatalog(credential, patch) {
      const target = credential === undefined ? (anonymous ?? states[0]) : states.find((state) => state.credential === credential);
      if (!target) throw new Error("Synthetic simulator has no account for the catalog update.");
      if (patch.revision !== undefined) target.revision = patch.revision;
      if (patch.providers !== undefined) target.providers = patch.providers.map(providerFromInput);
      if (patch.routes !== undefined) target.routes = [...patch.routes];
    },
    catalog(credential) {
      const target = credential === undefined ? anonymous : states.find((state) => state.credential === credential);
      if (!target) return undefined;
      return {
        revision: target.revision,
        providers: target.providers.map((provider) => ({ ...provider })),
        routes: target.routes.map((route) => ({ ...route })),
      };
    },
    recovery,
  };
}
