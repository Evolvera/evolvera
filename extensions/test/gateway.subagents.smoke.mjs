import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { establishIsolation, sandboxRoot } from "./lib/isolated-test.mjs";
import { resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import { trySymlinkFile } from "./lib/test-symlink.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const require = createRequire(import.meta.url);
const { createJiti } = require(path.join(sdkRoot, "node_modules/jiti/lib/jiti.cjs"));
const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(sdkRoot, "dist/index.js"),
    "@earendil-works/pi-ai/models": path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/models.js"),
    "@earendil-works/pi-ai": path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  },
});
const {
  readGatewaySessionHeader, gatewayDelegationAncestors, isValidGatewaySessionId, GATEWAY_DELEGATION_MAX_DEPTH,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/delegation.ts"));
const {
  classifyGatewayFallback, gatewayAccessActive, gatewayAuthorizedModels, gatewayFallbackChain,
  gatewayAccessBlockedMessage, gatewayModeConfigured,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/access.ts"));
const { createGatewayExtension } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { describeGatewayHttpError, describeGatewayStreamFailure, describeGatewayLocalDenial, describeGatewayCancellation } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GATEWAY_INFERENCE_UNREPORTED_USAGE } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-state.ts"));
const fallbackModule = await jiti.import(path.join(repoRoot, "extensions/model-fallback.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const TOKEN = "synthetic-delegated-device-token";
const IDENTITY = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const ACCOUNT = gatewayCredentialAccount(ORIGIN, IDENTITY);
const sessionsRoot = path.join(sandbox, "agent", "sessions");
const projectDir = path.join(sessionsRoot, "--synthetic-project--");

function seedSession(id, extra = {}) {
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, ...extra })}\n`);
  return file;
}

console.log("gateway subagents smoke: validated parent session delegation headers");
{
  const parentFile = seedSession("parent-1");
  const childHeader = { parentSession: parentFile };
  const childFile = seedSession("child-1", childHeader);
  const grandchildFile = seedSession("grandchild-1", { parentSession: childFile });
  assert.deepEqual(readGatewaySessionHeader(parentFile, [sessionsRoot]), { id: "parent-1" });
  assert.equal(readGatewaySessionHeader(childFile, [sessionsRoot])?.parentSession, parentFile);
  assert.equal(readGatewaySessionHeader(path.join(sandbox, "home", "outside.jsonl"), [sessionsRoot]), undefined, "a file outside the session root is rejected");
  fs.writeFileSync(path.join(sandbox, "home", "outside.jsonl"), fs.readFileSync(parentFile));
  assert.equal(readGatewaySessionHeader(path.join(sandbox, "home", "outside.jsonl"), [sessionsRoot]), undefined);
  const wrongName = path.join(projectDir, "2026-01-01T00-00-00-000Z_other.jsonl");
  fs.writeFileSync(wrongName, fs.readFileSync(parentFile));
  assert.equal(readGatewaySessionHeader(wrongName, [sessionsRoot]), undefined, "a header id that does not match the file name is rejected");
  const notSession = path.join(projectDir, "2026-01-01T00-00-00-000Z_notas.jsonl");
  fs.writeFileSync(notSession, `${JSON.stringify({ type: "message", id: "notas" })}\n`);
  assert.equal(readGatewaySessionHeader(notSession, [sessionsRoot]), undefined);
  assert.equal(readGatewaySessionHeader(`${parentFile}.txt`, [sessionsRoot]), undefined);
  assert.equal(readGatewaySessionHeader("relative_/path.jsonl", [sessionsRoot]), undefined);
  assert.equal(isValidGatewaySessionId("parent-1"), true);
  assert.equal(isValidGatewaySessionId("../evil"), false);
  assert.equal(isValidGatewaySessionId(""), false);
  const outsideNamed = path.join(sandbox, "home", "2026-01-01T00-00-00-000Z_escape-1.jsonl");
  fs.writeFileSync(outsideNamed, `${JSON.stringify({ type: "session", version: 3, id: "escape-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox })}\n`);
  const escapingLink = path.join(projectDir, "2026-01-01T00-00-00-000Z_escape-1.jsonl");
  if (trySymlinkFile(outsideNamed, escapingLink, "symlink delegation escape")) {
    assert.equal(readGatewaySessionHeader(escapingLink, [sessionsRoot]), undefined, "a symlink escaping the session root is rejected");
  }
  assert.deepEqual(gatewayDelegationAncestors(childFile, [sessionsRoot]).map((entry) => [entry.sessionId, entry.depth]), [["child-1", 1], ["parent-1", 2]]);
  assert.deepEqual(gatewayDelegationAncestors(grandchildFile, [sessionsRoot]).map((entry) => entry.sessionId), ["grandchild-1", "child-1", "parent-1"]);
  const escapedOutside = path.join(sandbox, "home", "outside.jsonl");
  const fakeChain = seedSession("chain-1", { parentSession: escapedOutside });
  assert.deepEqual(gatewayDelegationAncestors(fakeChain, [sessionsRoot]).map((entry) => entry.sessionId), ["chain-1"], "walking stops when an ancestor is outside the session root");
  let cycleA = path.join(projectDir, "2026-01-01T00-00-00-000Z_cycle-a.jsonl");
  const cycleBFile = path.join(projectDir, "2026-01-01T00-00-00-000Z_cycle-b.jsonl");
  fs.writeFileSync(cycleA, `${JSON.stringify({ type: "session", version: 3, id: "cycle-a", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, parentSession: cycleBFile })}\n`);
  fs.writeFileSync(cycleBFile, `${JSON.stringify({ type: "session", version: 3, id: "cycle-b", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, parentSession: cycleA })}\n`);
  assert.deepEqual(gatewayDelegationAncestors(cycleA, [sessionsRoot]).map((entry) => entry.sessionId), ["cycle-a", "cycle-b"], "a cyclic parent chain terminates");
  const chainFiles = [];
  let parent = undefined;
  for (let depth = 1; depth <= GATEWAY_DELEGATION_MAX_DEPTH + 2; depth += 1) {
    const file = seedSession(`depth-${depth}`, parent ? { parentSession: parent } : {});
    chainFiles.push(file);
    parent = file;
  }
  assert.equal(gatewayDelegationAncestors(chainFiles.at(-1), [sessionsRoot]).length, GATEWAY_DELEGATION_MAX_DEPTH, "ancestor walking is bounded");
}

console.log("gateway subagents smoke: gateway refusal classification");
{
  const context = { requestId: "req-1", route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" }, usage: GATEWAY_INFERENCE_UNREPORTED_USAGE };
  const messageOf = (description) => ({
    provider: "gateway", stopReason: "error", errorMessage: description.message,
    diagnostics: [{ type: "gateway_inference_error", details: description.diagnostic }],
  });
  const terminalCases = [
    ["unauthorized", new GatewayError("Gateway rejected the device credential; reauthenticate.", { code: "unauthorized", status: 401 })],
    ["forbidden", new GatewayError("The device is not authorized for this Gateway operation.", { code: "forbidden", status: 403 })],
    ["budget_exhausted", new GatewayError("The Gateway budget is exhausted.", { code: "budget_exhausted", status: 429, bindingRule: "connection.week" })],
    ["rate_limited", new GatewayError("The Gateway rate limit was reached.", { code: "rate_limited", status: 429 })],
    ["cancelled", new GatewayError("Gateway request was cancelled.", { code: "cancelled" })],
    ["timeout", new GatewayError("Gateway request timed out.", { code: "timeout" })],
    ["network", new GatewayError("Gateway request failed before receiving a response.", { code: "network" })],
    ["invalid_contract", new GatewayError("Gateway model catalog is incompatible with API /v1.", { code: "invalid_contract" })],
  ];
  for (const [label, error] of terminalCases) {
    const description = describeGatewayHttpError(error, context);
    const message = messageOf(description);
    assert.equal(classifyGatewayFallback(message), "terminal", `${label} must be terminal for fallback`);
    assert.equal(fallbackModule.classifyFallbackError(message), "none", `${label} must not advance the fallback chain`);
  }
  const unavailable = describeGatewayHttpError(new GatewayError("The Gateway is temporarily unavailable.", { code: "unavailable", status: 503 }), context);
  assert.equal(classifyGatewayFallback(messageOf(unavailable)), "alternative", "a pre-accept dependency refusal may try an authorized alternative");
  assert.equal(fallbackModule.classifyFallbackError(messageOf(unavailable)), "fallback");
  const streamFailure = describeGatewayStreamFailure({ code: "incomplete_response", detail: "the responses stream ended before its terminal event", phase: "incomplete", status: 200, context });
  assert.equal(classifyGatewayFallback(messageOf(streamFailure)), "terminal", "a post-content failure never switches model");
  const cancelledStream = describeGatewayCancellation("user", "stream", context);
  assert.equal(classifyGatewayFallback(messageOf(cancelledStream)), "terminal");
  const localDenial = describeGatewayLocalDenial("authentication", "Gateway has no active profile; run /gateway login.", context, "reauthenticate");
  assert.equal(classifyGatewayFallback(messageOf(localDenial)), "terminal");
  assert.equal(classifyGatewayFallback({ provider: "gateway", stopReason: "error", errorMessage: "Gateway rejected the request." }), "terminal", "a gateway message without diagnostics is terminal");
  assert.equal(classifyGatewayFallback({ provider: "openai", stopReason: "error", errorMessage: "429 rate limit" }), "none", "direct errors keep the original fallback classifier");
  assert.equal(classifyGatewayFallback(undefined), "none");
}

console.log("gateway subagents smoke: gateway access chain");
{
  const gatewayModels = [
    { id: "openai/responses/route-resp-a", provider: "gateway", api: "openai-responses", name: "A", contextWindow: 1000, maxTokens: 100 },
    { id: "openai/responses/route-resp-b", provider: "gateway", api: "openai-responses", name: "B", contextWindow: 1000, maxTokens: 100 },
    { id: "fallback/virtual", provider: "gateway", api: "pi-virtual", name: "V" },
    { id: "gpt-6-luna", provider: "openai", api: "openai-responses", name: "Direct" },
  ];
  const registry = (configured) => ({
    getAll: () => gatewayModels,
    find: (provider, id) => gatewayModels.find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => configured.has(model.provider),
  });
  const saved = process.env.PI_GATEWAY_URL;
  delete process.env.PI_GATEWAY_URL;
  try {
    assert.equal(gatewayModeConfigured(), false);
    assert.deepEqual(gatewayAuthorizedModels(registry(new Set(["gateway"]))).map((model) => model.id), ["openai/responses/route-resp-a", "openai/responses/route-resp-b"], "virtual entries are filtered at dispatch time");
    assert.equal(gatewayAccessActive(registry(new Set(["gateway"]))), true);
    assert.equal(gatewayAccessActive(registry(new Set(["openai"]))), false, "gateway models without authorization stay inactive");
    assert.deepEqual(gatewayFallbackChain(registry(new Set(["gateway"]))), [
      { provider: "gateway", model: "openai/responses/route-resp-a", level: "inherit" },
      { provider: "gateway", model: "openai/responses/route-resp-b", level: "inherit" },
    ]);
    assert.equal(gatewayAccessBlockedMessage("detail").includes("Direct providers stay unused"), true);
    process.env.PI_GATEWAY_URL = ORIGIN;
    assert.equal(gatewayModeConfigured(), true);
    assert.equal(gatewayAccessActive(registry(new Set())), true, "a configured corporate origin activates gateway fallback even without credentials");
    assert.equal(gatewayAccessActive(undefined), true);
  } finally {
    if (saved === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = saved;
  }
}

console.log("gateway subagents smoke: delegated profile resolution through the vault");
{
  const seedVaultStore = () => {
    const entries = new Map();
    const calls = [];
    return {
      entries, calls,
      async read(service, account) { calls.push(["read", service, account]); return entries.get(`${service}:${account}`); },
      async write(service, account, value) { entries.set(`${service}:${account}`, value); },
      async remove(service, account) { calls.push(["remove", service, account]); entries.delete(`${service}:${account}`); },
    };
  };
  const parentsFile = seedSession("delegation-parent");
  const childFile = seedSession("delegation-child", { parentSession: parentsFile });
  const unrelatedFile = seedSession("delegation-unrelated", { parentSession: path.join(sandbox, "home", "outside.jsonl") });
  const makeExtension = (vault) => {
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
    createGatewayExtension({ vault, fetchImpl: async () => { throw new Error("synthetic unit test refuses network"); } })(api);
    return { handlers, providers };
  };
  const contextFor = (sessionId, header) => {
    const notices = [];
    return {
      notices, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => sessionId, getHeader: () => header },
      ui: { notify(message, type) { notices.push({ message, type }); } },
    };
  };
  const vault = seedVaultStore();
  vault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount("delegation-parent")}`, JSON.stringify({ origin: ORIGIN, account: ACCOUNT }));
  vault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
  const { handlers, providers } = makeExtension(vault);
  const provider = providers.get("gateway");
  const childCtx = contextFor("delegation-child", { parentSession: childFile });
  handlers.get("event:session_start")({}, childCtx);
  const resolved = await provider.auth.apiKey.resolve();
  assert.equal(resolved?.auth.apiKey, TOKEN, "the delegated child resolves the holder credential from the protected vault");
  assert.equal(resolved?.auth.baseUrl, ORIGIN);
  assert.equal(resolved?.env?.PI_GATEWAY_PROFILE, ACCOUNT);
  assert.equal(resolved?.env?.PI_GATEWAY_ORIGIN, ORIGIN);
  assert.equal((await provider.auth.apiKey.check())?.source.length > 0, true);
  assert.equal(vault.calls.some(([kind, , account]) => kind === "remove" && account === `credential:${ACCOUNT}`), false);

  const parentCtx = contextFor("delegation-parent", {});
  handlers.get("event:session_start")({}, parentCtx);
  assert.equal((await provider.auth.apiKey.resolve())?.auth.apiKey, TOKEN, "the parent session keeps its own profile");

  const foreignVault = seedVaultStore();
  foreignVault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount("delegation-parent")}`, JSON.stringify({ origin: ORIGIN, account: ACCOUNT }));
  foreignVault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
  const foreign = makeExtension(foreignVault);
  const isolatedCtx = contextFor("isolated-worker", {});
  foreign.handlers.get("event:session_start")({}, isolatedCtx);
  assert.equal(await foreign.providers.get("gateway").auth.apiKey.resolve(), undefined, "an isolated session without a profile or validated parent fails clearly");
  assert.equal(await foreign.providers.get("gateway").auth.apiKey.check(), undefined);

  const escaped = makeExtension(foreignVault);
  escaped.handlers.get("event:session_start")({}, contextFor("escaped-child", { parentSession: unrelatedFile }));
  assert.equal(await escaped.providers.get("gateway").auth.apiKey.resolve(), undefined, "a parent reference outside the session root never delegates");

  const grandchildFile = seedSession("delegation-grandchild", { parentSession: childFile });
  const grand = makeExtension(vault);
  grand.handlers.get("event:session_start")({}, contextFor("delegation-grandchild", { parentSession: grandchildFile }));
  const grandResolved = await grand.providers.get("gateway").auth.apiKey.resolve();
  assert.equal(grandResolved?.auth.apiKey, TOKEN, "a persisted nested child resolves through the validated ancestor chain");

  const logoutCtx = contextFor("delegation-child", { parentSession: childFile });
  logoutCtx.ui.confirm = async () => true;
  handlers.get("event:session_start")({}, logoutCtx);
  assert.equal((await provider.auth.apiKey.resolve())?.auth.apiKey, TOKEN, "the delegated child restores the holder profile again");
  await handlers.get("command:gateway").handler("logout", logoutCtx);
  assert.equal(await provider.auth.apiKey.resolve(), undefined, "logout clears the delegated session");
  assert.equal(vault.entries.get(`pi.gateway.device.v1:credential:${ACCOUNT}`), TOKEN, "a delegated child never removes the holder credential");
  assert.equal(vault.entries.has(`pi.gateway.device.v1:${gatewayProfileAccount("delegation-parent")}`), true);
  assert.equal(logoutCtx.notices.some((entry) => /Gateway disconnected from this PI session/.test(entry.message)), true);
}

console.log("gateway subagents smoke: fallback router links subagents to the holder access");
{
  const thinkingMap = { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  const routeA = "openai/responses/route-resp-a";
  const routeB = "openai/responses/route-resp-b";
  const gatewayA = { provider: "gateway", id: routeA, api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap };
  const gatewayB = { provider: "gateway", id: routeB, api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap };
  const directModels = [
    { provider: "openai-codex", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "openai", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "refuseless", id: "deepseek-v4.1-flash-1214", api: "openai-completions", reasoning: true, thinkingLevelMap: thinkingMap },
  ];
  const state = { gatewayModels: [gatewayA, gatewayB], configured: new Set(["gateway", "openai-codex", "openai", "refuseless"]), refresh: async () => undefined };
  const registry = {
    getAll: () => [...state.gatewayModels, ...directModels],
    find: (provider, id) => [...state.gatewayModels, ...directModels].find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => state.configured.has(model.provider),
    refresh: async () => { await state.refresh(); },
  };
  const virtualModels = new Map();
  const handlers = new Map();
  const appended = [];
  const published = [];
  const pi = {
    registerVirtualModel(model) { virtualModels.set(`${model.provider}/${model.id}`, model); },
    on(name, handler) { handlers.set(name, handler); },
    appendEntry(type, data) { appended.push({ type: "custom", customType: type, data }); },
    events: { emit(channel, data) { published.push({ channel, data }); } },
  };
  fallbackModule.default(pi);
  const settle = handlers.get("agent_before_settle");
  const diagnosticMessage = (details, extra = {}) => ({
    provider: "gateway", stopReason: "error", errorMessage: "Gateway failure [detail]. No automatic retry; billing and quota are unchanged by this rejected request.",
    diagnostics: [{ type: "gateway_inference_error", timestamp: 1, details: { phase: "pre-stream", code: "unavailable", retryable: false, ambiguous: false, recovery: { retryable: false, automatic: false, decision: "manual-retry", reason: "synthetic" }, ...details } }],
    ...extra,
  });
  const alternative = diagnosticMessage({ code: "unavailable", phase: "pre-stream", ambiguous: false });
  const budget = diagnosticMessage({ code: "budget_exhausted", phase: "pre-stream", ambiguous: false, status: 429 });
  const postContent = diagnosticMessage({ code: "incomplete_response", phase: "incomplete", ambiguous: true });
  const savedGatewayUrl = process.env.PI_GATEWAY_URL;
  process.env.PI_GATEWAY_URL = ORIGIN;
  try {
    const luna = virtualModels.get("fallback/luna");
    const request = { model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
    const first = await luna.route(request, { modelRegistry: registry });
    assert.equal(first.model.provider, "gateway", "gateway access routes the child chain to the authorized catalog");
    assert.equal(first.model.id, routeA);
    assert.equal(first.thinkingLevel, "high");
    assert.deepEqual(first.state, { step: 0, runId: first.state.runId });
    assert.deepEqual(published.at(-1), { channel: "model-fallback:routed", data: { provider: "gateway", modelId: routeA } });
    assert.deepEqual(Object.keys(published.at(-1).data).sort(), ["modelId", "provider"], "only provider and model id travel on the routed event");

    const continuation = await luna.route({ ...request, reason: "continuation", state: first.state }, { modelRegistry: registry });
    assert.equal(continuation.model.id, routeA, "continuation keeps the authorized route");

    const budgetRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: budget } }, { modelRegistry: registry });
    assert.equal(budgetRetry.model.id, routeA, "a budget refusal never advances the chain");
    assert.equal(fallbackModule.classifyFallbackError(budget), "none");

    const terminalRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: diagnosticMessage({ code: "unauthorized", phase: "pre-stream", ambiguous: false, status: 401 }) } }, { modelRegistry: registry });
    assert.equal(terminalRetry.model.id, routeA, "a credential refusal never advances the chain");

    const alternativeRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: alternative } }, { modelRegistry: registry });
    assert.equal(alternativeRetry.model.id, routeB, "a pre-accept dependency refusal may use the next authorized route");
    assert.equal(alternativeRetry.state.step, 1);

    const stateEntry = (step) => ({ type: "custom", customType: "pi.virtual-model-state", data: { provider: "fallback", modelId: "luna", state: { step, runId: "run-1" } } });
    const branchWith = (assistant, step = 0) => [stateEntry(step), { type: "message", message: { role: "assistant", ...assistant } }];
    const settleContext = (branch) => ({ model: { provider: "fallback", id: "luna" }, modelRegistry: registry, sessionManager: { getBranch: () => branch } });

    const before = appended.length;
    assert.deepEqual(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeA, ...alternative }))), { continue: true }, "a safe alternative advances after the refusal settles");
    const advanced = appended.slice(before).find((entry) => entry.customType === "pi.virtual-model-state");
    assert.equal(advanced.data.state.step, 1, "the ledger state indexes the gateway chain");
    for (const terminal of [budget, postContent, diagnosticMessage({ code: "forbidden", phase: "pre-stream", ambiguous: false, status: 403 })]) {
      assert.equal(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeA, ...terminal }))), undefined, `terminal gateway failure ${terminal.diagnostics[0].details.code} must not advance`);
    }
    assert.equal(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeB, ...alternative }, 1))), undefined, "the last authorized route never advances");
    assert.equal(settle({ outcome: "error", context: {} }, settleContext([...branchWith({ model: routeA, ...alternative }), ...appended.slice(before)])), undefined, "a step advances at most once per run");
    assert.equal(settle({ outcome: "error", context: {} }, { model: { provider: "gateway", id: routeA }, modelRegistry: registry, sessionManager: { getBranch: () => [] } }), undefined, "a direct gateway selection is not a virtual chain");
  } finally {
    if (savedGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = savedGatewayUrl;
  }
}

console.log("gateway subagents smoke: corporate failures block without selecting a direct default");
{
  const virtualModels = new Map();
  const handlers = new Map();
  const pi = {
    registerVirtualModel(model) { virtualModels.set(`${model.provider}/${model.id}`, model); },
    on(name, handler) { handlers.set(name, handler); },
    appendEntry() {},
    events: { emit() {} },
  };
  fallbackModule.default(pi);
  const thinkingMap = { off: null, low: "low", medium: "medium", high: "high" };
  const directModels = [
    { provider: "openai-codex", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "openai", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
  ];
  const state = { gatewayModels: [], configured: new Set(["openai-codex", "openai"]), refreshCalls: 0 };
  const registry = {
    getAll: () => [...state.gatewayModels, ...directModels],
    find: (provider, id) => [...state.gatewayModels, ...directModels].find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => state.configured.has(model.provider),
    refresh: async () => { state.refreshCalls += 1; },
  };
  const savedGatewayUrl = process.env.PI_GATEWAY_URL;
  try {
    process.env.PI_GATEWAY_URL = ORIGIN;
    const luna = virtualModels.get("fallback/luna");
    const request = { model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
    await assert.rejects(async () => await luna.route(request, { modelRegistry: registry }), (error) => {
      assert.match(error.message, /Gateway access is configured/);
      assert.match(error.message, /Direct providers stay unused/);
      assert.equal(fallbackModule.classifyFallbackError({ stopReason: "error", errorMessage: error.message }), "none", "the blocked message never advances the chain");
      return true;
    }, "an isolated corporate worker without a gateway route fails clearly");
    assert.equal(state.refreshCalls, 1, "the router refreshes the authorized catalog before giving up");

    state.gatewayModels = [{ provider: "gateway", id: "openai/responses/route-resp-a", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap }];
    state.configured = new Set(["openai-codex", "openai"]);
    await assert.rejects(async () => await luna.route(request, { modelRegistry: registry }), /Gateway access is configured/, "an unauthorized gateway catalog blocks instead of selecting a direct account");

    state.configured = new Set(["gateway", "openai-codex", "openai"]);
    const routed = await luna.route(request, { modelRegistry: registry });
    assert.equal(routed.model.provider, "gateway");
    assert.equal(routed.model.id, "openai/responses/route-resp-a");

    delete process.env.PI_GATEWAY_URL;
    state.gatewayModels = [];
    state.configured = new Set(["openai-codex", "openai"]);
    const direct = await luna.route(request, { modelRegistry: registry });
    assert.equal(direct.model.provider, "openai-codex", "direct PI outside corporate mode keeps the original chain");
    assert.equal(direct.model.id, "gpt-6-luna");
  } finally {
    if (savedGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = savedGatewayUrl;
  }
}

console.log("gateway subagents smoke: PASS");
