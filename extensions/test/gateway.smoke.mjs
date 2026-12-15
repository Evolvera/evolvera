import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-smoke-"));
const originalFetch = globalThis.fetch;
const originalUrl = process.env.PI_GATEWAY_URL;
const originalPath = process.env.PATH;
const handlers = new Map();
const notices = [];
let confirmations = 0;
let confirmAnswer = true;
const keychainPath = path.join(sandbox, "gateway-test.keychain-db");
let keychainCreated = false;
const originalKeychains = spawnSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8" }).stdout;
const { createJiti } = await loadJiti(import.meta.url);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { GatewayClient, GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { createGatewayExtension } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));
const { GatewayVaultUnavailableError, NativeGatewayVault } = await jiti.import(path.join(repoRoot, "extensions/gateway/vault.ts"));
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const sdk = await import(pathToFileURL(path.join(sdkRoot, "dist/index.js")).href);
const { loadExtensions } = await import(pathToFileURL(path.join(sdkRoot, "dist/core/extensions/loader.js")).href);

try {
  const createKeychain = spawnSync("security", ["create-keychain", "-p", "synthetic-keychain-password", keychainPath], { encoding: "utf8" });
  assert.equal(createKeychain.status, 0, createKeychain.stderr);
  keychainCreated = true;
  const vault = new NativeGatewayVault(keychainPath);
  await vault.write("vault-smoke", "synthetic-account", "synthetic-vault-key");
  assert.equal(await vault.read("vault-smoke", "synthetic-account"), "synthetic-vault-key");
  await vault.remove("vault-smoke", "synthetic-account");
  assert.equal(await vault.read("vault-smoke", "synthetic-account"), undefined);
  const noSwiftPath = path.join(sandbox, "no-swift-bin");
  fs.mkdirSync(noSwiftPath);
  process.env.PATH = noSwiftPath;
  const unavailableVaultProbe = new NativeGatewayVault();
  await assert.rejects(unavailableVaultProbe.read("vault-smoke", "missing-account"), (error) => error instanceof GatewayVaultUnavailableError);
  process.env.PATH = originalPath;

  const loaded = await loadExtensions([path.join(repoRoot, "extensions/gateway/index.ts")], sandbox);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  assert.equal(loaded.runtime.pendingProviderRegistrations.length, 0);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations.length, 0);
  assert.ok(sdk.VERSION === "1.5.0");
  const fixture = createGatewaySimulator();
  const authFixture = createGatewaySimulator({ deviceCredential: "synthetic-device-credential" });
  let activeFetch = authFixture.fetch;
  globalThis.fetch = (...args) => activeFetch(...args);
  delete process.env.PI_GATEWAY_URL;

  const extensionApi = {
    registerCommand(name, command) { handlers.set(`command:${name}`, command); },
    on(name, handler) { handlers.set(`event:${name}`, handler); },
  };
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: (...args) => activeFetch(...args) })(extensionApi);
  assert.equal(handlers.has("command:gateway"), true);
  assert.equal(handlers.has("event:session_start"), true);
  assert.equal(handlers.has("event:session_shutdown"), true);

  let suppliedSecret = "synthetic-device-credential";
  let activeSessionId = "synthetic-session-a";
  const ctx = {
    ui: {
      async input() { return suppliedSecret; },
      async custom(factory) {
        let result;
        const component = factory({}, { fg(_color, value) { return value; } }, {
          matches(data, action) { return data === "\r" && action === "tui.select.confirm"; },
        }, (value) => { result = value; });
        component.handleInput(suppliedSecret);
        assert.equal(component.render(120).join("\n").includes(suppliedSecret), false);
        component.handleInput("\r");
        return result;
      },
      async confirm() { confirmations++; return confirmAnswer; },
      notify(message, type) { notices.push({ message, type }); },
    },
  };
  const command = handlers.get("command:gateway");
  ctx.sessionManager = { getSessionId() { return activeSessionId; } };
  ctx.hasUI = true;
  await handlers.get("event:session_start")(undefined, ctx);
  await command.handler("status", ctx);
  assert.match(notices.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(fixture.requests().length, 0);
  await command.handler("test", ctx);
  assert.match(notices.at(-1).message, /Synthetic profile read/);
  assert.equal(fixture.requests().length, 0);

  process.env.PI_GATEWAY_URL = "https://gateway.synthetic.invalid";
  await command.handler("login", ctx);
  assert.match(notices.at(-1).message, /Connected to https:\/\/gateway.synthetic.invalid as s\*\*\*@example\.invalid/);
  assert.equal(authFixture.requests().length, 1);
  suppliedSecret = "invalid-candidate";
  await command.handler("login", ctx);
  assert.match(notices.at(-1).message, /rejected the device credential/);
  suppliedSecret = "synthetic-device-credential";
  await command.handler("status", ctx);
  assert.match(notices.at(-1).message, /providers: synthetic-provider/);
  assert.equal(authFixture.requests().length, 4);
  await command.handler("profile", ctx);
  assert.match(notices.at(-1).message, /profile read completed/);
  assert.equal(authFixture.requests().length, 5);
  confirmAnswer = false;
  await command.handler("login", ctx);
  assert.equal(confirmations, 1);
  assert.equal(authFixture.requests().length, 6);
  confirmAnswer = true;
  await command.handler("status", ctx);
  assert.match(notices.at(-1).message, /s\*\*\*@example\.invalid/);
  assert.equal(authFixture.requests().length, 8);
  await handlers.get("event:session_shutdown")();
  handlers.clear();
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: (...args) => activeFetch(...args) })(extensionApi);
  await handlers.get("event:session_start")(undefined, ctx);
  const restartedCommand = handlers.get("command:gateway");
  await restartedCommand.handler("status", ctx);
  assert.match(notices.at(-1).message, /Connected to https:\/\/gateway.synthetic.invalid as s\*\*\*@example\.invalid/);
  assert.equal(authFixture.requests().length, 10);

  const fixtureB = createGatewaySimulator({
    deviceCredential: "synthetic-device-credential-b",
    profile: { issuer: "synthetic-issuer", identity: "b@example.invalid", organization: "organization-b", device: "device-b" },
    provider: { id: "provider-b", health: "healthy", operations: ["chat"] },
  });
  const handlersB = new Map();
  const extensionApiB = {
    registerCommand(name, value) { handlersB.set(`command:${name}`, value); },
    on(name, handler) { handlersB.set(`event:${name}`, handler); },
  };
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: fixtureB.fetch })(extensionApiB);
  activeSessionId = "synthetic-session-b";
  suppliedSecret = "synthetic-device-credential-b";
  await handlersB.get("event:session_start")(undefined, ctx);
  const gatewayB = handlersB.get("command:gateway");
  await gatewayB.handler("login", ctx);
  await gatewayB.handler("status", ctx);
  assert.match(notices.at(-1).message, /b\*\*\*@example\.invalid/);
  assert.match(notices.at(-1).message, /provider-b/);
  assert.equal(fixtureB.requests().length, 3);

  activeSessionId = "synthetic-session-a";
  suppliedSecret = "synthetic-device-credential";
  await restartedCommand.handler("logout", ctx);
  assert.match(notices.at(-1).message, /was not revoked/);
  await restartedCommand.handler("profile", ctx);
  assert.match(notices.at(-1).message, /Configure a Gateway device credential/);
  await gatewayB.handler("status", ctx);
  assert.match(notices.at(-1).message, /provider-b/);
  assert.equal(fixtureB.requests().length, 5);
  await restartedCommand.handler("login", ctx);
  const nativeErrorText = "synthetic-private-error-detail";
  activeFetch = async () => Response.json({ error: { code: "unauthorized", message: nativeErrorText } }, { status: 401 });
  await command.handler("profile", ctx);
  assert.equal(notices.at(-1).message.includes(nativeErrorText), false);
  assert.match(notices.at(-1).message, /rejected the device credential/);
  activeFetch = fixture.fetch;
  assert.equal(authFixture.requests()[0].path, "/v1/me");
  assert.equal(authFixture.requests()[0].hasAuthorization, true);
  assert.equal(authFixture.requests()[0].hasBody, false);
  assert.equal(authFixture.requests()[0].requestId.length > 0, true);
  assert.equal(authFixture.requests()[1].path, "/v1/me");
  assert.equal(authFixture.requests()[2].path, "/v1/me");
  assert.equal(authFixture.requests()[3].path, "/v1/providers");
  assert.equal(notices.some(({ message }) => message.includes("synthetic-device-credential")), false);
  await handlers.get("event:session_shutdown")();

  const noUiHandlers = new Map();
  const noUiApi = {
    registerCommand(name, value) { noUiHandlers.set(`command:${name}`, value); },
    on(name, handler) { noUiHandlers.set(`event:${name}`, handler); },
  };
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: authFixture.fetch })(noUiApi);
  const noUiContext = { ...ctx, hasUI: false, sessionManager: { getSessionId() { return "synthetic-session-no-ui"; } } };
  await noUiHandlers.get("event:session_start")(undefined, noUiContext);
  const noUiRequestCount = authFixture.requests().length;
  await noUiHandlers.get("command:gateway").handler("login", noUiContext);
  assert.match(notices.at(-1).message, /interactive PI TUI/);
  assert.equal(authFixture.requests().length, noUiRequestCount);
  await noUiHandlers.get("event:session_shutdown")();

  const failedVaultHandlers = new Map();
  const failedVaultApi = {
    registerCommand(name, value) { failedVaultHandlers.set(`command:${name}`, value); },
    on(name, handler) { failedVaultHandlers.set(`event:${name}`, handler); },
  };
  const failedVault = { async read() { return undefined; }, async write() { throw new Error("Native Gateway credential storage failed."); }, async remove() {} };
  createGatewayExtension({ vault: failedVault, fetchImpl: authFixture.fetch })(failedVaultApi);
  const failedVaultContext = { ...ctx, hasUI: true, sessionManager: { getSessionId() { return "synthetic-session-vault-failure"; } } };
  await failedVaultHandlers.get("event:session_start")(undefined, failedVaultContext);
  const failedVaultRequests = authFixture.requests().length;
  const failedVaultNotices = notices.length;
  await failedVaultHandlers.get("command:gateway").handler("login", failedVaultContext);
  assert.equal(authFixture.requests().length, failedVaultRequests + 1);
  assert.match(notices.at(-1).message, /credential storage failed/);
  assert.equal(notices.slice(failedVaultNotices).some(({ message }) => message.startsWith("Connected to ")), false);
  await failedVaultHandlers.get("event:session_shutdown")();

  let unexpectedVaultWrite = false;
  const unavailableKeychain = new NativeGatewayVault();
  process.env.PATH = noSwiftPath;
  const unavailableVault = {
    read: (...args) => unavailableKeychain.read(...args),
    async write(...args) { unexpectedVaultWrite = true; await unavailableKeychain.write(...args); },
    async remove(...args) { unexpectedVaultWrite = true; await unavailableKeychain.remove(...args); },
  };
  const ephemeralFixture = createGatewaySimulator({ deviceCredential: "synthetic-ephemeral-device-key" });
  const ephemeralHandlers = new Map();
  const ephemeralApi = {
    registerCommand(name, value) { ephemeralHandlers.set(`command:${name}`, value); },
    on(name, handler) { ephemeralHandlers.set(`event:${name}`, handler); },
  };
  activeSessionId = "synthetic-session-ephemeral";
  suppliedSecret = "synthetic-ephemeral-device-key";
  createGatewayExtension({ vault: unavailableVault, fetchImpl: ephemeralFixture.fetch })(ephemeralApi);
  await ephemeralHandlers.get("event:session_start")(undefined, ctx);
  await ephemeralHandlers.get("command:gateway").handler("login --ephemeral", ctx);
  assert.match(notices.at(-1).message, /Connected to https:\/\/gateway.synthetic.invalid/);
  await ephemeralHandlers.get("command:gateway").handler("logout", ctx);
  assert.match(notices.at(-1).message, /was not revoked/);
  assert.equal(unexpectedVaultWrite, false);
  assert.deepEqual(ephemeralFixture.requests().map(({ path }) => path), ["/v1/me"]);
  await ephemeralHandlers.get("event:session_shutdown")();
  process.env.PATH = originalPath;

  const revokedFixture = createGatewaySimulator({
    deviceCredential: "synthetic-device-credential-c",
    profile: { issuer: "synthetic-issuer", identity: "c@example.invalid", organization: "organization-c", device: "device-c" },
  });
  const handlersC = new Map();
  const extensionApiC = {
    registerCommand(name, value) { handlersC.set(`command:${name}`, value); },
    on(name, handler) { handlersC.set(`event:${name}`, handler); },
  };
  activeSessionId = "synthetic-session-c";
  suppliedSecret = "synthetic-device-credential-c";
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: revokedFixture.fetch })(extensionApiC);
  await handlersC.get("event:session_start")(undefined, ctx);
  await handlersC.get("command:gateway").handler("login", ctx);
  assert.equal(revokedFixture.requests().length, 1);
  await handlersC.get("event:session_shutdown")();
  handlersC.clear();
  createGatewayExtension({ vault: new NativeGatewayVault(keychainPath), fetchImpl: revokedFixture.fetch })(extensionApiC);
  await handlersC.get("event:session_start")(undefined, ctx);
  revokedFixture.revoke();
  await handlersC.get("command:gateway").handler("status", ctx);
  assert.match(notices.at(-1).message, /rejected the device credential/);
  assert.equal(revokedFixture.requests().length, 2);
  await handlersC.get("command:gateway").handler("status", ctx);
  assert.match(notices.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(revokedFixture.requests().length, 2);
  assert.deepEqual(revokedFixture.requests().map(({ path }) => path), ["/v1/me", "/v1/me"]);
  await handlersC.get("event:session_shutdown")();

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
    testClient(async () => Response.json({ error: { code: "forbidden", message: "Synthetic permission denied." } }, { status: 403 })).readProfile(),
    (error) => error instanceof GatewayError && error.code === "forbidden",
  );
  await assert.rejects(
    testClient(async () => Response.json({ error: { code: "unavailable", message: "Synthetic transient outage.", retryable: true } }, { status: 503 })).readProfile(),
    (error) => error instanceof GatewayError && error.code === "unavailable" && error.retryable === true,
  );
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
  if (typeof originalPath === "string") process.env.PATH = originalPath;
  if (originalUrl === undefined) delete process.env.PI_GATEWAY_URL;
  else process.env.PI_GATEWAY_URL = originalUrl;
  if (keychainCreated) spawnSync("security", ["delete-keychain", keychainPath], { encoding: "utf8" });
  fs.rmSync(sandbox, { recursive: true, force: true });
  assert.equal(spawnSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8" }).stdout, originalKeychains);
}
