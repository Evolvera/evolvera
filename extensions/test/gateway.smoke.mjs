import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-smoke-"));
const originalFetch = globalThis.fetch;
const originalUrl = process.env.PI_GATEWAY_URL;
const handlers = new Map();
const notices = [];
let confirmations = 0;
const { createJiti } = await loadJiti(import.meta.url);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { GatewayClient, GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { default: gatewayExtension } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const sdk = await import(pathToFileURL(path.join(sdkRoot, "dist/index.js")).href);
const { loadExtensions } = await import(pathToFileURL(path.join(sdkRoot, "dist/core/extensions/loader.js")).href);

try {
  const loaded = await loadExtensions([path.join(repoRoot, "extensions/gateway/index.ts")], sandbox);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  assert.equal(loaded.runtime.pendingProviderRegistrations.length, 0);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations.length, 0);
  assert.ok(sdk.VERSION === "1.5.0");
  const fixture = createGatewaySimulator();
  globalThis.fetch = fixture.fetch;
  delete process.env.PI_GATEWAY_URL;

  const extensionApi = {
    registerCommand(name, command) { handlers.set(`command:${name}`, command); },
    on(name, handler) { handlers.set(`event:${name}`, handler); },
  };
  gatewayExtension(extensionApi);
  assert.equal(handlers.has("command:gateway"), true);
  assert.equal(handlers.has("event:session_start"), true);
  assert.equal(handlers.has("event:session_shutdown"), true);

  const ctx = {
    ui: {
      async input() { return "synthetic-device-credential"; },
      async confirm() { confirmations++; return true; },
      notify(message, type) { notices.push({ message, type }); },
    },
  };
  const command = handlers.get("command:gateway");
  await handlers.get("event:session_start")();
  await command.handler("status", ctx);
  assert.match(notices.at(-1).message, /Disconnected/);
  assert.equal(fixture.requests().length, 0);
  await command.handler("test", ctx);
  assert.match(notices.at(-1).message, /Synthetic profile read/);
  assert.equal(fixture.requests().length, 0);

  process.env.PI_GATEWAY_URL = "https://gateway.synthetic.invalid";
  await command.handler("login", ctx);
  assert.match(notices.at(-1).message, /Connected to https:\/\/gateway.synthetic.invalid as identity verified/);
  assert.equal(fixture.requests().length, 1);
  await command.handler("status", ctx);
  assert.match(notices.at(-1).message, /1 provider\(s\) available/);
  assert.equal(fixture.requests().length, 3);
  await command.handler("profile", ctx);
  assert.match(notices.at(-1).message, /profile read completed/);
  assert.equal(fixture.requests().length, 4);
  await command.handler("login", ctx);
  assert.equal(confirmations, 1);
  assert.equal(fixture.requests().length, 5);
  await command.handler("logout", ctx);
  assert.match(notices.at(-1).message, /was not revoked/);
  await command.handler("profile", ctx);
  assert.match(notices.at(-1).message, /Configure a device credential/);
  await command.handler("login", ctx);
  const nativeErrorText = "synthetic-private-error-detail";
  globalThis.fetch = async () => Response.json({ error: { code: "unauthorized", message: nativeErrorText } }, { status: 401 });
  await command.handler("profile", ctx);
  assert.equal(notices.at(-1).message.includes(nativeErrorText), false);
  assert.match(notices.at(-1).message, /rejected the device credential/);
  globalThis.fetch = fixture.fetch;
  assert.equal(fixture.requests()[0].path, "/v1/me");
  assert.equal(fixture.requests()[0].hasAuthorization, true);
  assert.equal(fixture.requests()[0].hasBody, false);
  assert.equal(fixture.requests()[0].requestId.length > 0, true);
  assert.equal(fixture.requests()[1].path, "/v1/me");
  assert.equal(fixture.requests()[2].path, "/v1/providers");
  assert.equal(notices.some(({ message }) => message.includes("synthetic-device-credential")), false);
  await handlers.get("event:session_shutdown")();

  let fetchCount = 0;
  assert.throws(() => new GatewayClient({
    baseUrl: "http://gateway.synthetic.invalid",
    credentials: { async resolve() { return "not-sent"; } },
    fetchImpl: async () => { fetchCount++; return Response.json({}); },
  }), (error) => error instanceof GatewayError && error.code === "configuration");
  assert.equal(fetchCount, 0);

  const testClient = (fetchImpl) => new GatewayClient({
    baseUrl: "https://gateway.synthetic.invalid",
    credentials: { async resolve() { return "synthetic-key"; } },
    fetchImpl,
  });
  await assert.rejects(
    testClient(async (_url, init) => {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://other.synthetic.invalid/v1/me" } });
    }).readProfile(),
    (error) => error instanceof GatewayError && error.code === "redirect",
  );

  const client = testClient(fixture.fetch);
  const providers = await client.listProviders();
  assert.equal(providers.value[0].id, "synthetic-provider");
  const models = await client.listModels();
  assert.equal(models.value.items[0].route_id, "synthetic-route");
  const unchangedModels = await client.listModels({ etag: models.etag });
  assert.equal(unchangedModels.notModified, true);
  const inference = await client.infer("synthetic-provider", "chat", "synthetic-route", { prompt: "synthetic" }, {
    idempotencyKey: "synthetic-idempotency-key",
  });
  assert.equal(inference.value.result, "synthetic");
  const inferenceCall = fixture.requests().at(-1);
  assert.equal(inferenceCall.method, "POST");
  assert.equal(inferenceCall.path, "/v1/inference/synthetic-provider/chat");
  assert.equal(inferenceCall.routeId, "synthetic-route");
  assert.equal(inferenceCall.idempotencyKey, "synthetic-idempotency-key");
  assert.notEqual(inferenceCall.requestId, inferenceCall.idempotencyKey);
  const stream = await client.infer("synthetic-provider", "chat", "synthetic-route", { prompt: "synthetic" }, {
    idempotencyKey: "synthetic-stream-key",
    stream: true,
  });
  assert.equal(stream.value instanceof ReadableStream, true);

  await assert.rejects(
    testClient(async () => Response.json({ revision: "synthetic", items: [{}], next_cursor: null })).listModels(),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /API \/v1/.test(error.message),
  );
  await assert.rejects(
    testClient(async () => Response.json({ error: { code: "budget_exhausted", message: "Synthetic budget limit.", binding_rule: "synthetic-rule", retryable: false } }, {
      status: 429,
      headers: { "retry-after": "3" },
    })).readProfile(),
    (error) => error instanceof GatewayError && error.code === "budget_exhausted" && error.retryAfter === "3" && error.bindingRule === "synthetic-rule",
  );

  const timeoutClient = new GatewayClient({
    baseUrl: "https://gateway.synthetic.invalid",
    credentials: { async resolve() { return "synthetic-key"; } },
    timeoutMs: 5,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => undefined, 20);
      init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      }, { once: true });
    }),
  });
  await assert.rejects(timeoutClient.readProfile(), (error) => error instanceof GatewayError && error.code === "timeout");
  let responseBodyAborted = false;
  const bodyTimeoutClient = new GatewayClient({
    baseUrl: "https://gateway.synthetic.invalid",
    credentials: { async resolve() { return "synthetic-key"; } },
    timeoutMs: 5,
    fetchImpl: async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        const keepAlive = setTimeout(() => undefined, 20);
        init.signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          responseBodyAborted = true;
          controller.error(init.signal.reason);
        }, { once: true });
      },
    }), { headers: { "content-type": "application/json" } }),
  });
  await assert.rejects(bodyTimeoutClient.readProfile(), (error) => error instanceof GatewayError && error.code === "timeout");
  assert.equal(responseBodyAborted, true);

  const left = new AbortController();
  const right = new AbortController();
  const pending = [];
  const cancelClient = testClient(async (_url, init) => new Promise((resolve, reject) => {
    pending.push(resolve);
    if (init.signal.aborted) reject(init.signal.reason);
    else init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }));
  const cancelledRead = cancelClient.readProfile(left.signal);
  const independentRead = cancelClient.readProfile(right.signal);
  await new Promise((resolve) => setImmediate(resolve));
  left.abort();
  await assert.rejects(cancelledRead, (error) => error instanceof GatewayError && error.code === "cancelled");
  assert.equal(right.signal.aborted, false);
  pending[1](Response.json({ kind: "synthetic" }));
  await independentRead;

  console.log("gateway smoke: PASS");
} finally {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.PI_GATEWAY_URL;
  else process.env.PI_GATEWAY_URL = originalUrl;
  fs.rmSync(sandbox, { recursive: true, force: true });
}
