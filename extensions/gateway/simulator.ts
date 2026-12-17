import { GatewayError } from "./client.js";
import { GATEWAY_API_PREFIX, SYNTHETIC_PROFILE } from "./contract.js";

export interface GatewaySimulatorRequest {
  method: string;
  path: string;
  requestId: string | null;
  idempotencyKey: string | null;
  routeId: string | null;
  authorization: string | null;
  hasAuthorization: boolean;
  hasBody: boolean;
}

export interface GatewaySimulatorAccount {
  credential: string;
  profile?: Record<string, unknown>;
  provider?: { id: string; health: string; operations: string[] };
}

export interface GatewaySimulator {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  requests(): readonly GatewaySimulatorRequest[];
  revoke(credential?: string): void;
}

export interface GatewaySimulatorOptions {
  deviceCredential?: string;
  profile?: Record<string, unknown>;
  provider?: { id: string; health: string; operations: string[] };
  accounts?: readonly GatewaySimulatorAccount[];
}

const syntheticRoutes = [{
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
}];

const defaultProvider = { id: "synthetic-provider", health: "healthy", operations: ["chat"] };

export function createGatewaySimulator(options: GatewaySimulatorOptions = {}): GatewaySimulator {
  const calls: GatewaySimulatorRequest[] = [];
  const accounts = options.accounts
    ?? (options.deviceCredential ? [{ credential: options.deviceCredential, profile: options.profile, provider: options.provider }] : []);
  let revokedAll = false;
  const revoked = new Set<string>();

  function authenticate(header: string | null): GatewaySimulatorAccount | "anonymous" | undefined {
    if (accounts.length === 0) return "anonymous";
    if (!header?.startsWith("Bearer ")) return undefined;
    const token = header.slice("Bearer ".length);
    const account = accounts.find((candidate) => candidate.credential === token);
    if (!account) return undefined;
    if (revokedAll || revoked.has(token)) return undefined;
    return account;
  }

  return {
    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      const authorization = headers.get("authorization");
      calls.push({
        method: init.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        requestId: headers.get("x-request-id"),
        idempotencyKey: headers.get("idempotency-key"),
        routeId: headers.get("x-gateway-route"),
        authorization,
        hasAuthorization: headers.has("authorization"),
        hasBody: init.body !== undefined,
      });
      if (url.origin !== "https://gateway.synthetic.invalid" || !url.pathname.startsWith(`${GATEWAY_API_PREFIX}/`)) {
        throw new GatewayError("Synthetic Gateway rejected an unexpected destination.", { code: "configuration" });
      }
      const account = authenticate(authorization);
      if (account === undefined) {
        return Response.json({ error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false } }, { status: 401 });
      }
      const profile = account === "anonymous" ? options.profile ?? SYNTHETIC_PROFILE.profile : account.profile ?? options.profile ?? SYNTHETIC_PROFILE.profile;
      const provider = account === "anonymous" ? options.provider ?? defaultProvider : account.provider ?? options.provider ?? defaultProvider;
      if (url.pathname === `${GATEWAY_API_PREFIX}/me` && init.method === "GET") {
        return Response.json(profile, { headers: { "content-type": "application/json" } });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/providers` && init.method === "GET") {
        return Response.json({ providers: [provider] });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/models` && init.method === "GET") {
        if (headers.get("if-none-match") === '"synthetic"') return new Response(null, { status: 304, headers: { etag: '"synthetic"' } });
        return Response.json({ revision: "synthetic-revision", items: syntheticRoutes, next_cursor: null }, { headers: { etag: '"synthetic"' } });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/me/usage` && init.method === "GET") {
        return Response.json({ available_usd: "0.00", binding_rule: "synthetic", pending_usd: "0.00", official_quota: "0.00" });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/inference/synthetic-provider/chat` && init.method === "POST") {
        if (!headers.has("x-gateway-route") || !headers.has("idempotency-key")) {
          return Response.json({ error: { code: "invalid_request", message: "Synthetic request headers are incomplete.", retryable: false } }, { status: 422 });
        }
        if (headers.get("accept") === "text/event-stream") {
          return new Response('data: {"type":"message","content":"synthetic"}\n\n', { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ result: "synthetic" });
      }
      return Response.json({ error: { code: "not_found", message: "Synthetic route not found.", retryable: false } }, { status: 404 });
    },
    requests() {
      return calls.map((call) => ({ ...call }));
    },
    revoke(credential?: string) {
      if (credential) revoked.add(credential);
      else revokedAll = true;
    },
  };
}
