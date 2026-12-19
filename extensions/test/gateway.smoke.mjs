import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { establishIsolation, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const originalGatewayUrl = process.env.PI_GATEWAY_URL;
const originalAllowed = process.env.PI_GATEWAY_ALLOWED_ORIGINS;

const sdkRoot = resolvePiSdkRoot(import.meta.url);
const sdk = await import(pathToFileURL(path.join(sdkRoot, "dist/index.js")).href);
const { loadExtensions } = await import(pathToFileURL(path.join(sdkRoot, "dist/core/extensions/loader.js")).href);
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { GatewayClient, GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { createGatewayExtension } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));
const { GatewayVaultUnavailableError, NativeGatewayVault } = await jiti.import(path.join(repoRoot, "extensions/gateway/vault.ts"));
const { gatewayCredentialAccount, maskGatewayIdentity, readGatewayIdentity } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { parseGatewayOrigin } = await jiti.import(path.join(repoRoot, "extensions/gateway/origin.ts"));

function createMemoryVault() {
  const store = new Map();
  const calls = [];
  const failures = {};
  return {
    store,
    calls,
    failOn(action, error) { failures[action] = error; },
    async read(service, account) {
      calls.push(["read", service, account]);
      if (failures.read) throw failures.read;
      return store.get(`${service}:${account}`);
    },
    async write(service, account, value) {
      calls.push(["write", service, account]);
      if (failures.write) throw failures.write;
      store.set(`${service}:${account}`, value);
    },
    async remove(service, account) {
      calls.push(["remove", service, account]);
      if (failures.remove) throw failures.remove;
      store.delete(`${service}:${account}`);
    },
  };
}

function createExtension(vault, fetchImpl, options = {}) {
  const handlers = new Map();
  const providers = new Map();
  const api = {
    registerCommand(name, command) { handlers.set(`command:${name}`, command); },
    on(name, handler) { handlers.set(`event:${name}`, handler); },
    registerProvider(nameOrProvider, config) {
      const provider = typeof nameOrProvider === "string" ? { id: nameOrProvider, config } : nameOrProvider;
      providers.set(provider.id, provider);
    },
  };
  createGatewayExtension({ vault, fetchImpl, ...options })(api);
  assert.equal(handlers.has("command:gateway"), true);
  assert.equal(handlers.has("event:session_start"), true);
  assert.equal(handlers.has("event:session_shutdown"), true);
  assert.equal(providers.has("gateway"), true);
  handlers.providers = providers;
  return handlers;
}

function makeContext(options = {}) {
  const state = {
    secret: options.secret ?? "synthetic-device-credential",
    confirmAnswers: [...(options.confirmAnswers ?? [])],
    destinationAnswers: [...(options.destinationAnswers ?? [])],
    inputs: [...(options.inputs ?? [])],
    events: [],
  };
  const notices = [];
  const confirmCalls = [];
  const inputCalls = [];
  const customCalls = [];
  const ctx = {
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    sessionManager: { getSessionId() { return options.sessionId ?? "synthetic-session"; } },
    notices,
    confirmCalls,
    inputCalls,
    customCalls,
    state,
    ui: {
      async input(title, placeholder, inputOptions) {
        inputCalls.push({ title, placeholder });
        if (inputOptions?.signal?.aborted) return undefined;
        return state.inputs.shift();
      },
      async custom(factory) {
        customCalls.push(true);
        state.events.push("secret-prompt");
        let result;
        const component = factory({}, { fg(_color, value) { return value; } }, {
          matches(data, action) {
            if (action === "tui.select.confirm") return data === "\r";
            if (action === "tui.select.cancel") return data === "\u001b";
            return false;
          },
        }, (value) => { result = value; });
        component.handleInput(state.secret);
        const rendered = component.render(120).join("\n");
        if (state.secret) assert.equal(rendered.includes(state.secret), false, "secret input rendered the credential");
        component.handleInput("\r");
        return result;
      },
      async confirm(title, message) {
        confirmCalls.push({ title, message });
        state.events.push(`confirm:${title}`);
        if (title === "Confirm Gateway destination?") {
          return state.destinationAnswers.length ? state.destinationAnswers.shift() : true;
        }
        return state.confirmAnswers.length ? state.confirmAnswers.shift() : true;
      },
      notify(message, type) { notices.push({ message, type }); },
    },
  };
  return ctx;
}

async function start(handlers, ctx) {
  await handlers.get("event:session_start")(undefined, ctx);
}

try {
  assert.ok(["1.3.0", "1.4.0", "1.5.0", "1.7.0"].includes(sdk.VERSION),
    `SDK at ${sdkRoot} is ${sdk.VERSION}; the gateway smoke runs against a supported SDK baseline only`);
  const loaded = await loadExtensions([path.join(repoRoot, "extensions/gateway/index.ts")], sandbox);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  assert.equal(loaded.runtime.pendingProviderRegistrations.length, 0);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations.length, 1);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations[0].provider.id, "gateway");

  const identity = readGatewayIdentity({ issuer: "synthetic-issuer", identity: "synthetic-user@example.invalid", organization: "synthetic-organization", device: "synthetic-device" });
  assert.equal(maskGatewayIdentity(identity), "s***@example.invalid");
  assert.equal(maskGatewayIdentity({ ...identity, identity: "synthetic-user" }), "s***r");
  const account = gatewayCredentialAccount("https://gateway.synthetic.invalid", identity);
  assert.equal(account, gatewayCredentialAccount("https://gateway.synthetic.invalid", { ...identity }));
  assert.notEqual(account, gatewayCredentialAccount("https://other.synthetic.invalid", identity));
  assert.notEqual(account, gatewayCredentialAccount("https://gateway.synthetic.invalid", { ...identity, device: "synthetic-device-2" }));
  assert.match(account, /^[a-f0-9]{64}$/);

  const authFixture = createGatewaySimulator({ deviceCredential: "synthetic-device-credential" });
  let activeFetch = authFixture.fetch;
  const fetchImpl = (...args) => activeFetch(...args);
  delete process.env.PI_GATEWAY_URL;

  const vault = createMemoryVault();
  const handlers = createExtension(vault, fetchImpl);
  let ctx = makeContext({ sessionId: "synthetic-session-a" });
  await start(handlers, ctx);
  assert.equal(typeof handlers.get("command:gateway").getHelp, "function");
  await handlers.get("command:gateway").handler("help", ctx);
  assert.match(ctx.notices.at(-1).message, /\/gateway login/);
  assert.match(ctx.notices.at(-1).message, /remove the local credential for this device without revoking the device/);
  await handlers.get("command:gateway").handler("status", ctx);
  assert.match(ctx.notices.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(authFixture.requests().length, 0);
  await handlers.get("command:gateway").handler("test", ctx);
  assert.match(ctx.notices.at(-1).message, /Synthetic profile read/);
  assert.equal(authFixture.requests().length, 0);
  await handlers.get("command:gateway").handler("login synthetic-credential-in-arguments", ctx);
  assert.match(ctx.notices.at(-1).message, /Do not pass the Gateway credential as a command argument/);
  assert.equal(authFixture.requests().length, 0);
  assert.equal(ctx.customCalls.length, 0);

  const rpcContext = makeContext({ sessionId: "synthetic-session-rpc", mode: "rpc", hasUI: true });
  await start(handlers, rpcContext);
  await handlers.get("command:gateway").handler("login", rpcContext);
  assert.match(rpcContext.notices.at(-1).message, /Run Gateway login from an interactive PI TUI/);
  assert.equal(authFixture.requests().length, 0);
  assert.equal(rpcContext.customCalls.length, 0);

  const addressContext = makeContext({ sessionId: "synthetic-session-address", inputs: ["http://gateway.synthetic.invalid"] });
  await start(handlers, addressContext);
  await handlers.get("command:gateway").handler("login", addressContext);
  assert.match(addressContext.notices.at(-1).message, /must be an HTTPS origin/);
  assert.match(addressContext.notices.at(-1).message, /\[configuration\]/);
  assert.equal(addressContext.inputCalls.length, 1);
  assert.equal(authFixture.requests().length, 0);
  addressContext.state.inputs.push("https://gateway.synthetic.invalid/path");
  await handlers.get("command:gateway").handler("login", addressContext);
  assert.match(addressContext.notices.at(-1).message, /must be an HTTPS origin/);
  assert.equal(authFixture.requests().length, 0);
  addressContext.state.inputs.push(undefined);
  await handlers.get("command:gateway").handler("login", addressContext);
  assert.equal(addressContext.notices.filter(({ message }) => message.startsWith("Connected to ")).length, 0);
  addressContext.state.inputs.push("https://gateway.synthetic.invalid");
  await handlers.get("command:gateway").handler("login", addressContext);
  assert.match(addressContext.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as s\*\*\*@example\.invalid/);
  assert.equal(authFixture.requests().length, 1);
  assert.equal(authFixture.requests()[0].path, "/v1/me");
  assert.equal(authFixture.requests()[0].authorization, "Bearer synthetic-device-credential");
  assert.equal(addressContext.state.secret.includes("synthetic-device-credential"), true);
  assert.equal(addressContext.notices.some(({ message }) => message.includes("synthetic-device-credential")), false);

  const unavailableVault = {
    async read() { throw new GatewayVaultUnavailableError(); },
    async write() { throw new GatewayVaultUnavailableError(); },
    async remove() { throw new GatewayVaultUnavailableError(); },
  };
  process.env.PI_GATEWAY_URL = "https://gateway.synthetic.invalid";
  const unavailableContext = makeContext({ sessionId: "synthetic-session-unavailable" });
  const unavailableHandlers = createExtension(unavailableVault, fetchImpl);
  await start(unavailableHandlers, unavailableContext);
  const beforeUnavailable = authFixture.requests().length;
  await unavailableHandlers.get("command:gateway").handler("login", unavailableContext);
  assert.match(unavailableContext.notices.at(-1).message, /Native Gateway credential storage is unavailable\. Use \/gateway login --ephemeral/);
  assert.equal(authFixture.requests().length, beforeUnavailable);
  assert.equal(unavailableContext.customCalls.length, 0);
  unavailableContext.state.secret = "synthetic-ephemeral-device-key";
  const ephemeralFixture = createGatewaySimulator({ deviceCredential: "synthetic-ephemeral-device-key" });
  activeFetch = ephemeralFixture.fetch;
  unavailableContext.state.confirmAnswers.push(false);
  await unavailableHandlers.get("command:gateway").handler("login --ephemeral", unavailableContext);
  assert.equal(ephemeralFixture.requests().length, 1);
  assert.equal(unavailableContext.notices.some(({ message }) => message.startsWith("Connected to ")), false);
  await unavailableHandlers.get("command:gateway").handler("login --ephemeral", unavailableContext);
  assert.match(unavailableContext.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid/);
  assert.equal(unavailableContext.notices.some(({ message }) => message.includes("synthetic-ephemeral-device-key")), false);
  const unavailableVaultCalls = unavailableContext.customCalls.length;
  assert.equal(unavailableVaultCalls, 2);
  await unavailableHandlers.get("command:gateway").handler("logout", unavailableContext);
  assert.match(unavailableContext.notices.at(-1).message, /was not revoked/);
  await unavailableHandlers.get("command:gateway").handler("status", unavailableContext);
  assert.match(unavailableContext.notices.at(-1).message, /Native Gateway credential storage is unavailable/);
  await unavailableHandlers.get("event:session_shutdown")();
  activeFetch = authFixture.fetch;

  const persistentVault = createMemoryVault();
  const persistentHandlers = createExtension(persistentVault, fetchImpl);
  const contextA = makeContext({ sessionId: "synthetic-session-a" });
  await start(persistentHandlers, contextA);
  const beforeLogin = authFixture.requests().length;
  await persistentHandlers.get("command:gateway").handler("login", contextA);
  assert.match(contextA.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as s\*\*\*@example\.invalid\./);
  assert.equal(authFixture.requests().length, beforeLogin + 1);
  assert.equal(authFixture.requests().at(-1).path, "/v1/me");
  assert.equal(persistentVault.store.size, 2);
  const storedEntries = [...persistentVault.store.entries()];
  assert.equal(storedEntries.some(([, value]) => value === "synthetic-device-credential"), true);
  assert.equal(storedEntries.some(([key]) => key.endsWith(`credential:${account}`)), true);
  const profileEntry = storedEntries.find(([key]) => key.includes(":profile:"));
  assert.ok(profileEntry);
  assert.deepEqual(JSON.parse(profileEntry[1]), { origin: "https://gateway.synthetic.invalid", account });

  contextA.state.secret = "invalid-candidate";
  const beforeInvalid = authFixture.requests().length;
  await persistentHandlers.get("command:gateway").handler("login", contextA);
  assert.match(contextA.notices.at(-1).message, /rejected the device credential/);
  assert.match(contextA.notices.at(-1).message, /\[unauthorized\]/);
  assert.equal(authFixture.requests().length, beforeInvalid + 1);
  assert.equal(contextA.notices.at(-1).message.includes("invalid-candidate"), false);
  assert.equal(persistentVault.store.size, 2);
  contextA.state.secret = "synthetic-device-credential";
  await persistentHandlers.get("command:gateway").handler("status", contextA);
  assert.match(contextA.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as s\*\*\*@example\.invalid \(synthetic-organization\); providers: synthetic-provider/);
  assert.equal(authFixture.requests().at(-2).path, "/v1/me");
  assert.equal(authFixture.requests().at(-1).path, "/v1/providers");

  await persistentHandlers.get("command:gateway").handler("profile", contextA);
  assert.match(contextA.notices.at(-1).message, /profile read completed/);
  const beforeDecline = authFixture.requests().length;
  const beforeDeclineVault = persistentVault.calls.length;
  contextA.state.confirmAnswers = [false];
  await persistentHandlers.get("command:gateway").handler("login", contextA);
  assert.equal(contextA.confirmCalls.at(-1).title, "Switch Gateway profile?");
  assert.equal(authFixture.requests().length, beforeDecline + 1);
  assert.equal(persistentVault.calls.length, beforeDeclineVault);
  await persistentHandlers.get("command:gateway").handler("status", contextA);
  assert.match(contextA.notices.at(-1).message, /synthetic-provider/);

  contextA.state.secret = "";
  const beforeCancel = authFixture.requests().length;
  await persistentHandlers.get("command:gateway").handler("login", contextA);
  assert.equal(authFixture.requests().length, beforeCancel);
  await persistentHandlers.get("command:gateway").handler("status", contextA);
  assert.match(contextA.notices.at(-1).message, /synthetic-provider/);

  const fixtureB = createGatewaySimulator({
    deviceCredential: "synthetic-device-credential-b",
    profile: { issuer: "synthetic-issuer", identity: "b@example.invalid", organization: "organization-b", device: "device-b" },
    provider: { id: "provider-b", health: "healthy", operations: ["chat"] },
  });
  activeFetch = fixtureB.fetch;
  contextA.state.secret = "synthetic-device-credential-b";
  contextA.state.confirmAnswers = [true];
  await persistentHandlers.get("command:gateway").handler("login", contextA);
  assert.match(contextA.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as b\*\*\*@example\.invalid\./);
  await persistentHandlers.get("command:gateway").handler("status", contextA);
  assert.match(contextA.notices.at(-1).message, /b\*\*\*@example\.invalid/);
  assert.match(contextA.notices.at(-1).message, /providers: provider-b/);
  assert.equal(contextA.notices.at(-1).message.includes("synthetic-provider"), false);
  const afterSwitch = [...persistentVault.store.entries()];
  assert.equal(afterSwitch.some(([key]) => key.endsWith(`credential:${account}`)), false);
  assert.equal(afterSwitch.length, 2);

  const contextB = makeContext({ sessionId: "synthetic-session-b", secret: "synthetic-device-credential-b" });
  const handlersB = createExtension(persistentVault, fetchImpl);
  await start(handlersB, contextB);
  await handlersB.get("command:gateway").handler("login", contextB);
  assert.match(contextB.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as b\*\*\*@example\.invalid/);
  await handlersB.get("command:gateway").handler("status", contextB);
  assert.match(contextB.notices.at(-1).message, /providers: provider-b/);
  const logoutContext = makeContext({ sessionId: "synthetic-session-logout-a", secret: "synthetic-device-credential" });
  activeFetch = authFixture.fetch;
  const logoutHandlers = createExtension(persistentVault, fetchImpl);
  await start(logoutHandlers, logoutContext);
  await logoutHandlers.get("command:gateway").handler("login", logoutContext);
  assert.match(logoutContext.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid as s\*\*\*@example\.invalid/);
  const vaultBeforeLogout = persistentVault.store.size;
  await logoutHandlers.get("command:gateway").handler("logout", logoutContext);
  assert.match(logoutContext.notices.at(-1).message, /Gateway disconnected from this PI session; the device credential was not revoked/);
  assert.ok(persistentVault.store.size < vaultBeforeLogout);
  assert.equal([...persistentVault.store.keys()].some((key) => key.endsWith(`credential:${account}`)), false);
  await logoutHandlers.get("command:gateway").handler("profile", logoutContext);
  assert.match(logoutContext.notices.at(-1).message, /Configure a Gateway device credential/);
  activeFetch = fixtureB.fetch;
  await handlersB.get("command:gateway").handler("status", contextB);
  assert.match(contextB.notices.at(-1).message, /providers: provider-b/);
  assert.equal(contextB.notices.at(-1).message.includes("synthetic-device-credential-b"), false);

  const revokedFixture = createGatewaySimulator({
    deviceCredential: "synthetic-device-credential-c",
    profile: { issuer: "synthetic-issuer", identity: "c@example.invalid", organization: "organization-c", device: "device-c" },
    provider: { id: "provider-c", health: "healthy", operations: ["chat"] },
  });
  activeFetch = revokedFixture.fetch;
  const revokedVault = createMemoryVault();
  const revokedHandlers = createExtension(revokedVault, fetchImpl);
  const revokedContext = makeContext({ sessionId: "synthetic-session-c", secret: "synthetic-device-credential-c" });
  await start(revokedHandlers, revokedContext);
  await revokedHandlers.get("command:gateway").handler("login", revokedContext);
  assert.equal(revokedFixture.requests().length, 1);
  await revokedHandlers.get("event:session_shutdown")();
  const restartedHandlers = createExtension(revokedVault, fetchImpl);
  const restartedContext = makeContext({ sessionId: "synthetic-session-c", secret: "ignored-after-restart" });
  await start(restartedHandlers, restartedContext);
  revokedFixture.revoke();
  await restartedHandlers.get("command:gateway").handler("status", restartedContext);
  assert.match(restartedContext.notices.at(-1).message, /rejected the device credential/);
  assert.match(restartedContext.notices.at(-1).message, /\[unauthorized\]/);
  assert.deepEqual(revokedFixture.requests().map(({ path }) => path), ["/v1/me", "/v1/me"]);
  assert.equal(restartedContext.customCalls.length, 0);
  assert.equal(revokedVault.store.size, 0);
  await restartedHandlers.get("command:gateway").handler("status", restartedContext);
  assert.match(restartedContext.notices.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(revokedFixture.requests().length, 2);
  await restartedHandlers.get("event:session_shutdown")();

  const scopeFixture = createGatewaySimulator({
    deviceCredential: "synthetic-device-credential-d",
    profile: { issuer: "synthetic-issuer", identity: "d@example.invalid", organization: "organization-d", device: "device-d" },
    provider: { id: "provider-d", health: "healthy", operations: ["chat"] },
  });
  let scopeMode = "normal";
  activeFetch = async (input, init) => {
    if (scopeMode === "forbidden") return Response.json({ error: { code: "forbidden", message: "synthetic-private-scope-detail", retryable: false } }, { status: 403 });
    if (scopeMode === "unavailable") return Response.json({ error: { code: "unavailable", message: "synthetic-private-outage-detail", retryable: true } }, { status: 503 });
    if (scopeMode === "unauthorized") return Response.json({ error: { code: "unauthorized", message: "synthetic-private-auth-detail", retryable: false } }, { status: 401 });
    if (scopeMode === "network") throw new TypeError("synthetic network failure");
    return scopeFixture.fetch(input, init);
  };
  const scopeVault = createMemoryVault();
  const scopeHandlers = createExtension(scopeVault, fetchImpl);
  const scopeContext = makeContext({ sessionId: "synthetic-session-d", secret: "synthetic-device-credential-d" });
  await start(scopeHandlers, scopeContext);
  await scopeHandlers.get("command:gateway").handler("login", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /d\*\*\*@example\.invalid/);
  scopeMode = "forbidden";
  await scopeHandlers.get("command:gateway").handler("status", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /not authorized for this Gateway operation/);
  assert.match(scopeContext.notices.at(-1).message, /\[forbidden\]/);
  assert.equal(scopeContext.notices.at(-1).message.includes("synthetic-private-scope-detail"), false);
  assert.equal(scopeVault.store.size, 2);
  scopeMode = "unavailable";
  await scopeHandlers.get("command:gateway").handler("status", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /temporarily unavailable/);
  assert.match(scopeContext.notices.at(-1).message, /\[unavailable\]/);
  assert.equal(scopeVault.store.size, 2);
  scopeMode = "network";
  await scopeHandlers.get("command:gateway").handler("status", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /failed before receiving a response/);
  assert.match(scopeContext.notices.at(-1).message, /\[network\]/);
  assert.equal(scopeVault.store.size, 2);
  scopeMode = "unauthorized";
  await scopeHandlers.get("command:gateway").handler("status", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /rejected the device credential/);
  assert.match(scopeContext.notices.at(-1).message, /\[unauthorized\]/);
  assert.equal(scopeVault.store.size, 0);
  scopeMode = "normal";
  await scopeHandlers.get("command:gateway").handler("status", scopeContext);
  assert.match(scopeContext.notices.at(-1).message, /Configure a Gateway device credential/);
  await scopeHandlers.get("event:session_shutdown")();

  const redirectVault = createMemoryVault();
  let redirectRequests = 0;
  activeFetch = async () => {
    redirectRequests += 1;
    return new Response(null, { status: 302, headers: { location: "https://other.synthetic.invalid/v1/me" } });
  };
  const redirectHandlers = createExtension(redirectVault, fetchImpl);
  const redirectContext = makeContext({ sessionId: "synthetic-session-redirect", secret: "synthetic-device-credential" });
  await start(redirectHandlers, redirectContext);
  await redirectHandlers.get("command:gateway").handler("login", redirectContext);
  assert.match(redirectContext.notices.at(-1).message, /redirects are not followed/);
  assert.match(redirectContext.notices.at(-1).message, /\[redirect\]/);
  assert.equal(redirectRequests, 1);
  assert.equal(redirectVault.store.size, 0);
  assert.equal(redirectContext.notices.some(({ message }) => message.startsWith("Connected to ")), false);
  await redirectHandlers.get("event:session_shutdown")();

  const failingVault = createMemoryVault();
  failingVault.failOn("write", new Error("Native Gateway credential storage failed."));
  activeFetch = authFixture.fetch;
  const failingHandlers = createExtension(failingVault, fetchImpl);
  const failingContext = makeContext({ sessionId: "synthetic-session-vault-failure", secret: "synthetic-device-credential" });
  await start(failingHandlers, failingContext);
  await failingHandlers.get("command:gateway").handler("login", failingContext);
  assert.match(failingContext.notices.at(-1).message, /credential storage failed/);
  assert.equal(failingVault.store.size, 0);
  assert.equal(failingContext.notices.some(({ message }) => message.startsWith("Connected to ")), false);
  await failingHandlers.get("command:gateway").handler("status", failingContext);
  assert.match(failingContext.notices.at(-1).message, /Configure a Gateway device credential/);
  await failingHandlers.get("event:session_shutdown")();

  const cleanupVault = createMemoryVault();
  const cleanupHandlers = createExtension(cleanupVault, fetchImpl);
  const cleanupContext = makeContext({ sessionId: "synthetic-session-cleanup", secret: "synthetic-device-credential" });
  await start(cleanupHandlers, cleanupContext);
  await cleanupHandlers.get("command:gateway").handler("login", cleanupContext);
  assert.match(cleanupContext.notices.at(-1).message, /Connected to /);
  cleanupVault.failOn("remove", new Error("Test vault remove failure."));
  await cleanupHandlers.get("command:gateway").handler("logout", cleanupContext);
  assert.match(cleanupContext.notices.at(-1).message, /local credential cleanup failed/);
  assert.equal(cleanupContext.notices.at(-1).type, "error");
  await cleanupHandlers.get("event:session_shutdown")();

  // Native Keychain storage is macOS-only; on Linux it must fail explicitly and
  // the ephemeral fallback is covered below. The macOS vault.swift helper is not
  // verified in this environment.
  if (process.platform !== "darwin") {
    const nativeVault = new NativeGatewayVault();
    await assert.rejects(nativeVault.read("synthetic-service", "synthetic-account"), (error) => error instanceof GatewayVaultUnavailableError);
    await assert.rejects(nativeVault.write("synthetic-service", "synthetic-account", "synthetic-secret"), (error) => error instanceof GatewayVaultUnavailableError);
    await assert.rejects(nativeVault.remove("synthetic-service", "synthetic-account"), (error) => error instanceof GatewayVaultUnavailableError);
  }
  assert.equal(fs.existsSync(path.join(sandbox, "home", ".pi")), false, "gateway tests touched the real PI home");

  // Destination confirmation guards the secret before any network send.
  const confirmVault = createMemoryVault();
  activeFetch = authFixture.fetch;
  const confirmHandlers = createExtension(confirmVault, fetchImpl);
  const confirmContext = makeContext({ sessionId: "synthetic-session-confirm", secret: "synthetic-device-credential" });
  await start(confirmHandlers, confirmContext);
  await confirmHandlers.get("command:gateway").handler("login", confirmContext);
  assert.match(confirmContext.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid/);
  assert.equal(confirmContext.confirmCalls[0].title, "Confirm Gateway destination?");
  assert.match(confirmContext.confirmCalls[0].message, /Send the device credential over HTTPS to gateway\.synthetic\.invalid:443\?/);
  assert.equal(confirmContext.state.events.indexOf("confirm:Confirm Gateway destination?") < confirmContext.state.events.indexOf("secret-prompt"), true);

  const requestsBeforeDecline = authFixture.requests().length;
  const vaultBeforeDecline = JSON.stringify([...confirmVault.store]);
  const customBeforeDecline = confirmContext.customCalls.length;
  confirmContext.state.destinationAnswers.push(false);
  confirmContext.state.secret = "synthetic-device-credential-b";
  await confirmHandlers.get("command:gateway").handler("login", confirmContext);
  assert.equal(authFixture.requests().length, requestsBeforeDecline);
  assert.equal(JSON.stringify([...confirmVault.store]), vaultBeforeDecline);
  assert.equal(confirmContext.customCalls.length, customBeforeDecline);
  await confirmHandlers.get("command:gateway").handler("status", confirmContext);
  assert.match(confirmContext.notices.at(-1).message, /as s\*\*\*@example\.invalid \(synthetic-organization\); providers: synthetic-provider/);
  await confirmHandlers.get("event:session_shutdown")();

  const cancelVault = createMemoryVault();
  const cancelContext = makeContext({ sessionId: "synthetic-session-cancel", destinationAnswers: [false] });
  const cancelHandlers = createExtension(cancelVault, fetchImpl);
  await start(cancelHandlers, cancelContext);
  const requestsBeforeCancel = authFixture.requests().length;
  await cancelHandlers.get("command:gateway").handler("login", cancelContext);
  assert.equal(authFixture.requests().length, requestsBeforeCancel);
  assert.equal(cancelVault.store.size, 0);
  assert.equal(cancelContext.customCalls.length, 0);
  assert.equal(cancelContext.confirmCalls.length, 1);
  await cancelHandlers.get("event:session_shutdown")();

  // Optional configured allowlist rejects origins before prompting for the secret.
  const allowedContext = makeContext({ sessionId: "synthetic-session-allowed" });
  const allowedVault = createMemoryVault();
  const allowedHandlers = createExtension(allowedVault, fetchImpl);
  await start(allowedHandlers, allowedContext);
  process.env.PI_GATEWAY_ALLOWED_ORIGINS = "https://allowed.synthetic.invalid";
  const requestsBeforeAllowed = authFixture.requests().length;
  await allowedHandlers.get("command:gateway").handler("login", allowedContext);
  assert.match(allowedContext.notices.at(-1).message, /not listed in PI_GATEWAY_ALLOWED_ORIGINS/);
  assert.match(allowedContext.notices.at(-1).message, /\[configuration\]/);
  assert.equal(allowedContext.customCalls.length, 0);
  assert.equal(allowedContext.confirmCalls.length, 0);
  assert.equal(authFixture.requests().length, requestsBeforeAllowed);
  process.env.PI_GATEWAY_ALLOWED_ORIGINS = "http://gateway.synthetic.invalid";
  await allowedHandlers.get("command:gateway").handler("login", allowedContext);
  assert.match(allowedContext.notices.at(-1).message, /contains an invalid origin/);
  assert.equal(allowedContext.customCalls.length, 0);
  assert.equal(authFixture.requests().length, requestsBeforeAllowed);
  process.env.PI_GATEWAY_ALLOWED_ORIGINS = "https://allowed.synthetic.invalid, https://gateway.synthetic.invalid";
  await allowedHandlers.get("command:gateway").handler("login", allowedContext);
  assert.match(allowedContext.notices.at(-1).message, /Connected to https:\/\/gateway\.synthetic\.invalid/);
  assert.equal(authFixture.requests().length, requestsBeforeAllowed + 1);
  await allowedHandlers.get("event:session_shutdown")();
  if (originalAllowed === undefined) delete process.env.PI_GATEWAY_ALLOWED_ORIGINS;
  else process.env.PI_GATEWAY_ALLOWED_ORIGINS = originalAllowed;

  // IP literals and localhost are rejected unless the test override enables loopback only.
  const destinationError = /IP literals and localhost are not allowed/;
  for (const literal of ["https://127.0.0.1:4443", "https://[::1]:4443", "https://localhost:4443", "https://sub.localhost:4443", "https://localhost.", "https://sub.localhost.:4443", "https://LOCALHOST.", "https://127.0.0.1.", "https://192.168.1.10"]) {
    assert.throws(() => parseGatewayOrigin(literal), destinationError);
  }
  assert.equal(parseGatewayOrigin("https://127.0.0.1:4443", { allowLoopback: true }).origin, "https://127.0.0.1:4443");
  assert.equal(parseGatewayOrigin("https://[::1]:4443", { allowLoopback: true }).origin, "https://[::1]:4443");
  assert.throws(() => parseGatewayOrigin("https://192.168.1.10", { allowLoopback: true }), destinationError);

  const savedUrl = process.env.PI_GATEWAY_URL;
  process.env.PI_GATEWAY_URL = "https://127.0.0.1:4443";
  const literalContext = makeContext({ sessionId: "synthetic-session-literal" });
  const literalHandlers = createExtension(createMemoryVault(), fetchImpl);
  await start(literalHandlers, literalContext);
  const requestsBeforeLiteral = authFixture.requests().length;
  await literalHandlers.get("command:gateway").handler("login", literalContext);
  assert.match(literalContext.notices.at(-1).message, destinationError);
  assert.equal(literalContext.customCalls.length, 0);
  assert.equal(literalContext.confirmCalls.length, 0);
  assert.equal(authFixture.requests().length, requestsBeforeLiteral);
  await literalHandlers.get("event:session_shutdown")();

  let loopbackFetches = 0;
  const loopbackFetch = async (_url, init) => {
    loopbackFetches += 1;
    return authFixture.fetch("https://gateway.synthetic.invalid/v1/me", init);
  };
  const overrideContext = makeContext({ sessionId: "synthetic-session-loopback-override", secret: "synthetic-device-credential" });
  const overrideHandlers = createExtension(createMemoryVault(), loopbackFetch, { allowLoopback: true });
  await start(overrideHandlers, overrideContext);
  await overrideHandlers.get("command:gateway").handler("login", overrideContext);
  assert.match(overrideContext.notices.at(-1).message, /Connected to https:\/\/127\.0\.0\.1:4443/);
  assert.match(overrideContext.confirmCalls[0].message, /127\.0\.0\.1:4443/);
  assert.equal(loopbackFetches, 1);
  await overrideHandlers.get("event:session_shutdown")();
  process.env.PI_GATEWAY_URL = savedUrl;

  // Same device, two sessions share the local credential entry; logout in one removes it.
  // Another device in the same vault remains functional.
  const sharedVault = createMemoryVault();
  activeFetch = authFixture.fetch;
  const shared1 = createExtension(sharedVault, fetchImpl);
  const sharedCtx1 = makeContext({ sessionId: "synthetic-session-same-device-1", secret: "synthetic-device-credential" });
  await start(shared1, sharedCtx1);
  await shared1.get("command:gateway").handler("login", sharedCtx1);
  assert.match(sharedCtx1.notices.at(-1).message, /Connected to .*s\*\*\*@example\.invalid/);
  const shared2 = createExtension(sharedVault, fetchImpl);
  const sharedCtx2 = makeContext({ sessionId: "synthetic-session-same-device-2", secret: "synthetic-device-credential" });
  await start(shared2, sharedCtx2);
  await shared2.get("command:gateway").handler("login", sharedCtx2);
  assert.match(sharedCtx2.notices.at(-1).message, /Connected to .*s\*\*\*@example\.invalid/);
  assert.equal([...sharedVault.store.keys()].filter((key) => key.endsWith(`credential:${account}`)).length, 1);
  activeFetch = fixtureB.fetch;
  const sharedDeviceB = createExtension(sharedVault, fetchImpl);
  const sharedCtxB = makeContext({ sessionId: "synthetic-session-same-device-b", secret: "synthetic-device-credential-b" });
  await start(sharedDeviceB, sharedCtxB);
  await sharedDeviceB.get("command:gateway").handler("login", sharedCtxB);
  assert.match(sharedCtxB.notices.at(-1).message, /Connected to .*b\*\*\*@example\.invalid/);
  activeFetch = authFixture.fetch;
  await shared1.get("command:gateway").handler("logout", sharedCtx1);
  assert.match(sharedCtx1.notices.at(-1).message, /Gateway disconnected from this PI session; the device credential was not revoked/);
  assert.equal([...sharedVault.store.keys()].some((key) => key.endsWith(`credential:${account}`)), false);
  const shared2Restarted = createExtension(sharedVault, fetchImpl);
  const sharedCtx2Restarted = makeContext({ sessionId: "synthetic-session-same-device-2", secret: "ignored-after-logout" });
  await start(shared2Restarted, sharedCtx2Restarted);
  const requestsBeforeSharedStatus = authFixture.requests().length;
  await shared2Restarted.get("command:gateway").handler("status", sharedCtx2Restarted);
  assert.match(sharedCtx2Restarted.notices.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(authFixture.requests().length, requestsBeforeSharedStatus);
  activeFetch = fixtureB.fetch;
  const sharedBRestarted = createExtension(sharedVault, fetchImpl);
  const sharedCtxBRestarted = makeContext({ sessionId: "synthetic-session-same-device-b", secret: "ignored" });
  await start(sharedBRestarted, sharedCtxBRestarted);
  await sharedBRestarted.get("command:gateway").handler("status", sharedCtxBRestarted);
  assert.match(sharedCtxBRestarted.notices.at(-1).message, /providers: provider-b/);

  const fixture = createGatewaySimulator();
  let fetchCount = 0;
  assert.throws(() => new GatewayClient({
    baseUrl: "http://gateway.synthetic.invalid",
    credentials: { async resolve() { return "not-sent"; } },
    fetchImpl: async () => { fetchCount += 1; return Response.json({}); },
  }), (error) => error instanceof GatewayError && error.code === "configuration");
  for (const invalid of ["https://gateway.synthetic.invalid/path", "https://user:pass@gateway.synthetic.invalid", "https://gateway.synthetic.invalid?query=1"]) {
    assert.throws(() => new GatewayClient({
      baseUrl: invalid,
      credentials: { async resolve() { return "not-sent"; } },
      fetchImpl: async () => { fetchCount += 1; return Response.json({}); },
    }), (error) => error instanceof GatewayError && error.code === "configuration");
  }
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
  let emptyCredentialFetches = 0;
  const emptyCredentialClient = new GatewayClient({
    baseUrl: "https://gateway.synthetic.invalid",
    credentials: { async resolve() { return ""; } },
    fetchImpl: async () => { emptyCredentialFetches += 1; return Response.json({}); },
  });
  await assert.rejects(emptyCredentialClient.readProfile(), (error) => error instanceof GatewayError && error.code === "authentication");
  assert.equal(emptyCredentialFetches, 0);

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
  assert.equal(inferenceCall.hasBody, true);
  assert.equal(inferenceCall.authorization, "Bearer synthetic-key");
  assert.equal(inferenceCall.requestId.length > 0, true);
  assert.notEqual(inferenceCall.requestId, inferenceCall.idempotencyKey);
  const stream = await client.infer("synthetic-provider", "chat", "synthetic-route", { prompt: "synthetic" }, {
    idempotencyKey: "synthetic-stream-key",
    stream: true,
  });
  assert.equal(stream.value instanceof ReadableStream, true);

  await assert.rejects(
    testClient(async () => Response.json({ error: { code: "unauthorized", message: "Synthetic credential rejected." } }, { status: 401 })).readProfile(),
    (error) => error instanceof GatewayError && error.code === "unauthorized" && error.status === 401,
  );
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
  await assert.rejects(
    testClient(async () => new Response("not json", { headers: { "content-type": "application/json" } })).readProfile(),
    (error) => error instanceof GatewayError && error.code === "invalid_contract",
  );
  await assert.rejects(
    testClient(async () => { throw new TypeError("synthetic transport failure"); }).readProfile(),
    (error) => error instanceof GatewayError && error.code === "network",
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

  const multi = createGatewaySimulator({
    accounts: [
      {
        credential: "synthetic-account-a",
        profile: { issuer: "synthetic-issuer", identity: "a@example.invalid", organization: "org-a", device: "device-a" },
        provider: { id: "provider-a", health: "healthy", operations: ["chat"] },
      },
      {
        credential: "synthetic-account-b",
        profile: { issuer: "synthetic-issuer", identity: "b@example.invalid", organization: "org-b", device: "device-b" },
        provider: { id: "provider-b", health: "healthy", operations: ["chat"] },
      },
    ],
  });
  const multiA = new GatewayClient({ baseUrl: "https://gateway.synthetic.invalid", credentials: { async resolve() { return "synthetic-account-a"; } }, fetchImpl: multi.fetch });
  const multiB = new GatewayClient({ baseUrl: "https://gateway.synthetic.invalid", credentials: { async resolve() { return "synthetic-account-b"; } }, fetchImpl: multi.fetch });
  assert.equal((await multiA.readProfile()).value.identity, "a@example.invalid");
  assert.equal((await multiA.listProviders()).value[0].id, "provider-a");
  assert.equal((await multiB.readProfile()).value.identity, "b@example.invalid");
  assert.equal((await multiB.listProviders()).value[0].id, "provider-b");
  multi.revoke("synthetic-account-a");
  await assert.rejects(multiA.readProfile(), (error) => error instanceof GatewayError && error.code === "unauthorized");
  assert.equal((await multiB.readProfile()).value.identity, "b@example.invalid");
  multi.revoke();
  await assert.rejects(multiB.readProfile(), (error) => error instanceof GatewayError && error.code === "unauthorized");
  const wrong = new GatewayClient({ baseUrl: "https://gateway.synthetic.invalid", credentials: { async resolve() { return "synthetic-wrong"; } }, fetchImpl: multi.fetch });
  await assert.rejects(wrong.readProfile(), (error) => error instanceof GatewayError && error.code === "unauthorized");
  assert.equal(multi.requests().every((request) => request.path.startsWith("/v1/")), true);
  await assert.rejects(
    multi.fetch("https://other.synthetic.invalid/v1/me"),
    (error) => error instanceof GatewayError && error.code === "configuration",
  );

  console.log("gateway smoke: PASS");
} finally {
  if (originalGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
  else process.env.PI_GATEWAY_URL = originalGatewayUrl;
  if (originalAllowed === undefined) delete process.env.PI_GATEWAY_ALLOWED_ORIGINS;
  else process.env.PI_GATEWAY_ALLOWED_ORIGINS = originalAllowed;
}
