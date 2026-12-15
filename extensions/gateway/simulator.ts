import { GatewayError } from "./client.js";
import { GATEWAY_API_PREFIX, SYNTHETIC_PROFILE } from "./contract.js";

export interface GatewaySimulatorRequest {
  method: string;
  path: string;
  requestId: string | null;
  idempotencyKey: string | null;
  routeId: string | null;
  hasAuthorization: boolean;
  hasBody: boolean;
}

export interface GatewaySimulator {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  requests(): readonly GatewaySimulatorRequest[];
  revoke(): void;
}

export interface GatewaySimulatorOptions {
  deviceCredential?: string;
  profile?: Record<string, unknown>;
  provider?: { id: string; health: string; operations: string[] };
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

export function createGatewaySimulator(options: GatewaySimulatorOptions = {}): GatewaySimulator {
  const calls: GatewaySimulatorRequest[] = [];
  let revoked = false;
  return {
    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        requestId: headers.get("x-request-id"),
        idempotencyKey: headers.get("idempotency-key"),
        routeId: headers.get("x-gateway-route"),
        hasAuthorization: headers.has("authorization"),
        hasBody: init.body !== undefined,
      });
      if (url.origin !== "https://gateway.synthetic.invalid" || !url.pathname.startsWith(`${GATEWAY_API_PREFIX}/`)) {
        throw new GatewayError("Synthetic Gateway rejected an unexpected destination.", { code: "configuration" });
      }
      if (options.deviceCredential && (revoked || headers.get("authorization") !== `Bearer ${options.deviceCredential}`)) {
        return Response.json({ error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false } }, { status: 401 });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/me` && init.method === "GET") {
        return Response.json(options.profile ?? SYNTHETIC_PROFILE.profile, { headers: { "content-type": "application/json" } });
      }
      if (url.pathname === `${GATEWAY_API_PREFIX}/providers` && init.method === "GET") {
        const provider = options.provider ?? { id: "synthetic-provider", health: "healthy", operations: ["chat"] };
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
    revoke() {
      revoked = true;
    },
  };
}
