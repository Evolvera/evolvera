import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { establishIsolation } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
const { GatewayCatalogStore, projectGatewayCatalog } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
const { createGatewayInferenceLedger } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference.ts"));
const {
  GATEWAY_CONTROLS_OFF, GATEWAY_REPLAY_FIELD, GATEWAY_REPLAY_ROUTE_FIELD, GatewayControlStore,
  applyGatewayRouteControls, deriveGatewayReplayRecords, evaluateGatewayRouteControls,
  gatewayRouteIdentity, resolveRequestedThinking, selectGatewayResponseOutput, sameGatewayRouteIdentity,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/controls.ts"));
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const TOKEN_A = "synthetic-controls-token-a";
const ACCOUNT_A = "a".repeat(64);
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const encoder = new TextEncoder();

function route(overrides) {
  return {
    context: 100000, max_output: 4096, input: ["text", "image"], efforts: ["low", "medium", "high"],
    fast: false, persistent: false, ...overrides,
  };
}
const routeControls = route({ route_id: "route-controls", provider: "openai", model: "gpt-6.3-astra", name: "Astra Controls", operation: "responses", fast: true, persistent: true });
const routeControlsB = route({ route_id: "route-controls-b", provider: "openai", model: "gpt-6.3-astra-b", name: "Astra Controls B", operation: "responses", fast: true, persistent: true });
const routePlain = route({ route_id: "route-plain", provider: "openai", model: "gpt-6.3-astra-plain", name: "Astra Plain", operation: "responses", efforts: ["low", "medium"], fast: false, persistent: false });
const routeChatPersistent = route({ route_id: "route-chat-persist", provider: "openrouter", model: "openai/gpt-6.3-astra", name: "Chat Persist", operation: "chat-completions", efforts: ["low", "medium"], fast: false, persistent: true });
const routes = [routeControls, routeControlsB, routePlain, routeChatPersistent];
const providers = [
  { id: "openai", health: "healthy", operations: ["responses"] },
  { id: "openrouter", health: "healthy", operations: ["chat-completions"] },
];
const toolDef = {
  name: "read",
  description: "Read a synthetic file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function user(text) { return { role: "user", content: text, timestamp: 2 }; }
function systemContext(messages, tools, prompt = "Synthetic system prompt.") {
  return { messages: [{ role: "system", content: prompt, timestamp: 1, ...(tools ? { toolsAdded: tools } : {}) }, ...messages] };
}
function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sse(chunks, headers = {}) {
  return new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function responsesSse({ text = "Hello", id = "resp_controls", output, usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, status = "completed", incomplete } = {}) {
  const items = output ?? [];
  const events = [
    ["", { type: "response.created", response: { id } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_controls", role: "assistant", content: [] } }],
    ["", { type: "response.output_text.delta", output_index: 0, delta: text }],
    ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_controls", role: "assistant", content: [{ type: "output_text", text }] } }],
  ];
  const response = { id, status, output: items, usage, ...(incomplete ? { incomplete_details: { reason: incomplete } } : {}) };
  events.push(["", { type: status === "incomplete" ? "response.incomplete" : "response.completed", response }]);
  return frames(events);
}
function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function createHarness(options = {}) {
  const profile = { origin: ORIGIN, account: ACCOUNT_A, credential: TOKEN_A };
  const simulator = options.simulator ?? createGatewaySimulator({ accounts: [{ credential: TOKEN_A, profile: IDENTITY_A, providers, routes }] });
  const store = new GatewayCatalogStore();
  const projection = projectGatewayCatalog(routes, { origin: ORIGIN });
  store.commit({ profile, revision: "rev-controls-1", fetchedAt: Date.now(), providers, routes, models: projection.models, excluded: projection.excluded });
  const ledger = createGatewayInferenceLedger();
  const controlStore = options.controlStore ?? new GatewayControlStore();
  const controlSession = options.sessionId ?? "synthetic-controls-session";
  const state = { active: true, profile, controller: new AbortController() };
  const host = {
    catalog: store,
    async activeProfile() { return state.profile; },
    isProfileActive(candidate) {
      return state.active && !!state.profile && state.profile.origin === candidate.origin && state.profile.account === candidate.account && state.profile.credential === candidate.credential;
    },
    clientFor() { throw new Error("Synthetic host does not use the catalog client for inference."); },
    async onUnauthorized() {},
    async onForbidden() {},
    inference: {
      ledger,
      fetchImpl: options.fetchImpl ?? simulator.fetch,
      signal: () => state.controller.signal,
      session: () => ({
        sessionId: controlSession,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId, delegated: true } : {}),
      }),
      controls: { resolve: (identity) => controlStore.resolve(controlSession, identity) },
    },
  };
  const provider = createGatewayProvider(host);
  const model = (routeId) => {
    const found = store.models().find((entry) => entry.route.route_id === routeId);
    if (!found) throw new Error(`Synthetic harness has no model ${routeId}.`);
    return found;
  };
  const identityFor = (routeId) => {
    const found = routes.find((entry) => entry.route_id === routeId);
    if (!found) throw new Error(`Synthetic harness has no route identity ${routeId}.`);
    return gatewayRouteIdentity(ORIGIN, found);
  };
  const setControls = (fast, persistent, routeId = "route-controls") => {
    const identity = identityFor(routeId);
    controlStore.clear(controlSession);
    if (fast) controlStore.setFast(controlSession, identity, true);
    else if (persistent) controlStore.setPersistent(controlSession, identity, true);
  };
  const setControlsForRoute = (routeId, fast, persistent) => setControls(fast, persistent, routeId);
  const run = async (routeId, context, requestOptions = {}) => {
    const events = [];
    const stream = provider.streamSimple(model(routeId), context, {
      apiKey: state.profile?.credential ?? TOKEN_A, sessionId: controlSession, ...requestOptions,
    });
    for await (const event of stream) events.push(event);
    const last = events.at(-1);
    const result = await stream.result().catch(() => undefined);
    if (last && (last.type === "done" || last.type === "error")) {
      assert.equal(result, last.type === "done" ? last.message : last.error, "stream result did not match its terminal event");
    }
    return { events, last, result, requests: simulator.inferenceRequests(), ledger: ledger.latest() };
  };
  return { profile, simulator, store, ledger, host, provider, model, run, state, setControls, setControlsForRoute, controlStore, controlSession, identityFor };
}

function assertNonRetryableMessage(errorMessage, label) {
  assert.equal(typeof errorMessage, "string", `${label}: missing error message`);
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${errorMessage}`);
  }
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage }), false, `${label}: PI classifier accepted retry: ${errorMessage}`);
  assert.equal(/billing/i.test(errorMessage), true, `${label}: missing non-retryable billing marker: ${errorMessage}`);
  assert.equal(/no automatic retry/i.test(errorMessage), true, `${label}: missing no automatic retry marker: ${errorMessage}`);
}

console.log("gateway controls smoke: control state store and route evaluation");
{
  const store = new GatewayControlStore();
  const identityA = gatewayRouteIdentity(ORIGIN, routeControls);
  const identityB = gatewayRouteIdentity(ORIGIN, routeControlsB);
  assert.equal(store.snapshot("s1"), undefined);
  assert.deepEqual(store.resolve("s1", identityA), GATEWAY_CONTROLS_OFF);
  assert.deepEqual(store.setFast("s1", identityA, true), { fast: true, persistent: false });
  assert.equal(sameGatewayRouteIdentity(store.snapshot("s1").identity, identityA), true);
  assert.deepEqual(store.resolve("s1", identityA), { fast: true, persistent: false });
  assert.deepEqual(store.resolve("s1", identityB), GATEWAY_CONTROLS_OFF, "route A opt-in applied to route B");
  assert.deepEqual(store.resolve("s2", identityA), GATEWAY_CONTROLS_OFF, "control state leaked across sessions");
  assert.deepEqual(store.setPersistent("s1", identityA, true), { fast: false, persistent: true }, "persistent did not turn fast off");
  assert.deepEqual(store.setFast("s1", identityA, true), { fast: true, persistent: false }, "fast did not turn persistent off");
  assert.deepEqual(store.setPersistent("s1", identityB, true), { fast: false, persistent: true });
  assert.equal(store.snapshot("s1").identity.routeId, "route-controls-b");
  assert.deepEqual(store.resolve("s1", identityA), GATEWAY_CONTROLS_OFF, "route switch kept the previous route opt-in");
  store.prune((identity) => identity.routeId === "route-controls-b");
  assert.equal(sameGatewayRouteIdentity(store.snapshot("s1").identity, identityB), true);
  store.prune((identity) => identity.routeId === "route-controls");
  assert.equal(store.snapshot("s1"), undefined, "prune kept a removed route opt-in");
  store.setFast("s1", identityA, true);
  store.clear("s1");
  assert.equal(store.snapshot("s1"), undefined);

  assert.equal(evaluateGatewayRouteControls({ route: routeControls, api: "openai-responses", controls: { fast: true, persistent: false } }), undefined);
  const fastDenied = evaluateGatewayRouteControls({ route: routePlain, api: "openai-responses", controls: { fast: true, persistent: false } });
  assert.equal(fastDenied?.code, "fast_unsupported");
  assert.match(fastDenied.reason, /not confirmed/);
  const persistentDenied = evaluateGatewayRouteControls({ route: routePlain, api: "openai-responses", controls: { fast: false, persistent: true } });
  assert.equal(persistentDenied?.code, "persistent_unsupported");
  const chatPersistent = evaluateGatewayRouteControls({ route: routeChatPersistent, api: "openai-completions", controls: { fast: false, persistent: true } });
  assert.equal(chatPersistent?.code, "persistent_unsupported");
  const conflict = evaluateGatewayRouteControls({ route: routeControls, api: "openai-responses", controls: { fast: true, persistent: true } });
  assert.equal(conflict?.code, "control_conflict");

  assert.equal(resolveRequestedThinking({ thinkingLevel: "medium" }).level, "medium");
  assert.equal(resolveRequestedThinking({ thinkingLevel: "off" }), undefined);
  assert.equal(resolveRequestedThinking({ thinkingLevel: "medium", thinkingLevelMap: { medium: null } }).unconfirmed, true);
  assert.equal(resolveRequestedThinking({ thinkingLevel: "medium", thinkingLevelMap: { medium: "medium" } }).effort, "medium");
  assert.equal(resolveRequestedThinking({ thinkingLevel: "high", thinkingLevelMap: { high: null } }).unconfirmed, true);
  const thinkingDenied = evaluateGatewayRouteControls({
    route: routePlain, api: "openai-responses", controls: GATEWAY_CONTROLS_OFF,
    thinking: { thinkingLevel: "high", thinkingLevelMap: { high: null } },
  });
  assert.equal(thinkingDenied?.code, "thinking_unsupported");
  const thinkingEffortDenied = evaluateGatewayRouteControls({
    route: routePlain, api: "openai-responses", controls: GATEWAY_CONTROLS_OFF,
    thinking: { thinkingLevel: "high" },
  });
  assert.equal(thinkingEffortDenied?.code, "thinking_unsupported");
  assert.equal(evaluateGatewayRouteControls({
    route: routePlain, api: "openai-responses", controls: GATEWAY_CONTROLS_OFF,
    thinking: { thinkingLevel: "medium" },
  }), undefined);
  console.log("  control store and route evaluation ok");
}

console.log("gateway controls smoke: delegated child controls stay bound to the child session and route");
{
  const controls = new GatewayControlStore();
  const parent = createHarness({ controlStore: controls, sessionId: "synthetic-controls-parent" });
  const child = createHarness({ controlStore: controls, sessionId: "synthetic-controls-child", parentSessionId: "synthetic-controls-parent" });
  parent.simulator.setInference(() => sse([responsesSse({ text: "parent" })]));
  child.simulator.setInference(() => sse([responsesSse({ text: "child" })]));
  controls.setPersistent("synthetic-controls-child", child.identityFor("route-controls"), true);
  const parentRun = await parent.run("route-controls", systemContext([user("delegated parent" )]));
  const childRun = await child.run("route-controls", systemContext([user("delegated child") ]));
  assert.equal(parentRun.last.type, "done", parentRun.last.error?.errorMessage);
  assert.equal(parentRun.requests.at(-1).body.reasoning?.experimental?.persistent, undefined, "the child control leaked into the parent session");
  assert.equal(childRun.last.type, "done");
  assert.deepEqual(childRun.requests.at(-1).body.reasoning?.experimental?.persistent, { deadline: "24h", clock: { type: "hosted" } });
  assert.equal(childRun.ledger.sessionId, "synthetic-controls-child");
  assert.equal(childRun.ledger.parentSessionId, "synthetic-controls-parent");
  assert.equal(childRun.ledger.delegated, true);
  console.log("  delegated child controls stay bound to its session and route ok");
}

console.log("gateway controls smoke: bodies for mode off, on and denied");
{
  const harness = createHarness();
  harness.simulator.setInference(() => sse([responsesSse({ text: "off-reply" })], { "x-request-id": "req-off" }));
  const off = await harness.run("route-controls", systemContext([user("off prompt")], [toolDef]), { reasoning: "medium" });
  assert.equal(off.last.type, "done");
  const offRequest = off.requests.at(-1);
  assert.equal(offRequest.body.model, "gpt-6.3-astra");
  assert.equal(offRequest.body.reasoning?.effort, "medium");
  assert.equal("fast" in offRequest.body, false, "off mode sent a fast field");
  assert.equal(offRequest.body.reasoning?.experimental, undefined, "off mode sent a persistent block");
  const serializedOff = JSON.stringify(offRequest.body);
  assert.equal(serializedOff.includes("experimental"), false);
  assert.equal(serializedOff.includes("clock"), false);

  harness.setControls(true, false);
  harness.simulator.setInference(() => sse([responsesSse({ text: "fast-reply", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } })], { "x-request-id": "req-fast" }));
  const fast = await harness.run("route-controls", systemContext([user("fast prompt")], [toolDef]), { reasoning: "medium" });
  assert.equal(fast.last.type, "done");
  const fastRequest = fast.requests.at(-1);
  assert.equal(fastRequest.body.fast, true, "fast mode did not send fast=true");
  assert.equal(fastRequest.body.service_tier, undefined, "fast mode invented a service_tier");
  assert.equal(fastRequest.body.ultrafast, undefined, "fast mode invented ultrafast");
  assert.equal(fastRequest.body.reasoning?.effort, undefined, "fast mode kept a fixed effort");
  const fastCost = fast.last.message.usage.cost;
  assert.equal([fastCost.input, fastCost.output, fastCost.cacheRead, fastCost.cacheWrite, fastCost.total].every((value) => value === 0), true, "fast mode invented a cost multiplier");

  const deniedHarness = createHarness();
  deniedHarness.setControlsForRoute("route-plain", true, false);
  deniedHarness.simulator.setInference(() => sse([responsesSse({ text: "never" })]));
  const denied = await deniedHarness.run("route-plain", systemContext([user("denied prompt")]));
  assert.equal(denied.last.type, "error");
  assert.equal(denied.requests.length, 0, "denied fast control reached the origin");
  const deniedMessage = denied.last.error.errorMessage;
  assert.match(deniedMessage, /denied locally/);
  assert.match(deniedMessage, /fast_unsupported/);
  assert.match(deniedMessage, /not confirmed/);
  assert.match(deniedMessage, /No request was sent/);
  assertNonRetryableMessage(deniedMessage, "denied fast control");
  const deniedDiagnostic = (denied.last.error.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
  assert.equal(deniedDiagnostic.phase, "local");
  assert.equal(deniedDiagnostic.code, "fast_unsupported");

  const persistentHarness = createHarness();
  persistentHarness.setControls(false, true);
  persistentHarness.simulator.setInference(() => sse([responsesSse({ text: "persist-reply" })], { "x-request-id": "req-persist" }));
  const persistent = await persistentHarness.run("route-controls", systemContext([user("persist prompt")], [toolDef]), { reasoning: "high" });
  assert.equal(persistent.last.type, "done");
  const persistentRequest = persistent.requests.at(-1);
  assert.equal("fast" in persistentRequest.body, false);
  assert.equal(persistentRequest.body.service_tier, undefined);
  assert.equal(persistentRequest.body.background, undefined, "persistent mode forced background storage");
  assert.equal(persistentRequest.body.reasoning?.effort, undefined, "persistent mode kept fixed effort");
  assert.deepEqual(persistentRequest.body.reasoning?.experimental, {
    persistent: { deadline: "24h", clock: { type: "hosted" } },
  });
  const clockTools = persistentRequest.body.tools.filter((tool) => tool?.type === "clock");
  assert.equal(clockTools.length, 1, "hosted clock tool was not included exactly once");
  assert.equal(persistentRequest.body.tools.some((tool) => tool?.name === "read"), true, "user tool disappeared");
  const includes = persistentRequest.body.include.filter((entry) => entry === "reasoning.encrypted_content");
  assert.equal(includes.length, 1, "encrypted reasoning include was not unique");

  const persistentDeniedHarness = createHarness();
  persistentDeniedHarness.setControlsForRoute("route-plain", false, true);
  const persistentDeniedRun = await persistentDeniedHarness.run("route-plain", systemContext([user("persist denied")]));
  assert.equal(persistentDeniedRun.last.type, "error");
  assert.equal(persistentDeniedRun.requests.length, 0, "denied persistent control reached the origin");
  assert.match(persistentDeniedRun.last.error.errorMessage, /persistent_unsupported/);
  assert.match(persistentDeniedRun.last.error.errorMessage, /not confirmed/);
  assertNonRetryableMessage(persistentDeniedRun.last.error.errorMessage, "denied persistent control");

  const chatHarness = createHarness();
  chatHarness.setControlsForRoute("route-chat-persist", false, true);
  const chatDenied = await chatHarness.run("route-chat-persist", systemContext([user("persist chat")]));
  assert.equal(chatDenied.last.type, "error");
  assert.equal(chatDenied.requests.length, 0);
  assert.match(chatDenied.last.error.errorMessage, /persistent_unsupported/);
  assert.match(chatDenied.last.error.errorMessage, /native Responses operation/);

  const routeBoundFastHarness = createHarness();
  routeBoundFastHarness.setControlsForRoute("route-controls", true, false);
  routeBoundFastHarness.simulator.setInference(() => sse([responsesSse({ text: "b reply" })]));
  const routeBoundFast = await routeBoundFastHarness.run("route-controls-b", systemContext([user("b prompt")]), { reasoning: "medium" });
  assert.equal(routeBoundFast.last.type, "done");
  assert.equal("fast" in routeBoundFast.requests.at(-1).body, false, "Fast opt-in from route A applied to confirming route B");
  assert.equal(routeBoundFast.requests.at(-1).body.reasoning?.effort, "medium");

  const routeBoundPersistentHarness = createHarness();
  routeBoundPersistentHarness.setControlsForRoute("route-controls", false, true);
  routeBoundPersistentHarness.simulator.setInference(() => sse([responsesSse({ text: "b plain reply" })]));
  const routeBoundPersistent = await routeBoundPersistentHarness.run("route-controls-b", systemContext([user("b plain prompt")]), { reasoning: "medium" });
  assert.equal(routeBoundPersistent.last.type, "done");
  assert.equal("fast" in routeBoundPersistent.requests.at(-1).body, false);
  assert.equal(routeBoundPersistent.requests.at(-1).body.reasoning?.experimental, undefined, "Persistent opt-in from route A applied to confirming route B");
  assert.equal(Boolean(routeBoundPersistent.requests.at(-1).body.tools?.some?.((tool) => tool?.type === "clock")), false);

  const thinkingHarness = createHarness();
  thinkingHarness.simulator.setInference(() => sse([responsesSse({ text: "thinking-reply" })]));
  const thinking = await thinkingHarness.run("route-plain", systemContext([user("thinking ok")]), { reasoning: "low" });
  assert.equal(thinking.last.type, "done");
  assert.equal(thinking.requests.at(-1).body.reasoning?.effort, "low");
  const unsupportedThinking = await thinkingHarness.run("route-plain", systemContext([user("thinking bad")]), { reasoning: "high" });
  assert.equal(unsupportedThinking.last.type, "error");
  assert.equal(unsupportedThinking.requests.length, 1, "unsupported thinking reached the origin");
  assert.match(unsupportedThinking.last.error.errorMessage, /denied locally/);
  assert.match(unsupportedThinking.last.error.errorMessage, /thinking_unsupported/);
  assertNonRetryableMessage(unsupportedThinking.last.error.errorMessage, "unsupported thinking");
  console.log("  bodies for mode off, on and denied ok");
}

console.log("gateway controls smoke: persistent payload rewrite is idempotent and strips conflicting effort updates");
{
  const payload = {
    model: "stale-model",
    stream: true,
    store: false,
    input: [
      { type: "configuration_update", reasoning: { effort: "high" } },
      { type: "configuration_update", text: "keep this update" },
      { type: "configuration_update", reasoning: { effort: "medium" }, instructions: "keep instructions" },
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
    ],
    tools: [{ type: "function", name: "read" }, { type: "clock" }],
    include: ["other.include", "reasoning.encrypted_content", "reasoning.encrypted_content"],
    reasoning: { effort: "high", summary: "auto" },
  };
  const input = { route: routeControls, api: "openai-responses", controls: { fast: false, persistent: true } };
  const once = applyGatewayRouteControls(payload, input);
  const twice = applyGatewayRouteControls(once, input);
  assert.deepEqual(twice, once, "persistent rewrite was not idempotent");
  assert.equal(once.model, "gpt-6.3-astra");
  assert.equal(once.reasoning.effort, undefined);
  assert.equal(once.reasoning.summary, "auto");
  assert.deepEqual(once.reasoning.experimental, { persistent: { deadline: "24h", clock: { type: "hosted" } } });
  assert.equal(once.tools.filter((tool) => tool?.type === "clock").length, 1);
  assert.equal(once.include.filter((entry) => entry === "reasoning.encrypted_content").length, 1);
  assert.deepEqual(once.include.slice(0, 2), ["other.include", "reasoning.encrypted_content"]);
  assert.equal(once.input.length, 3, "conflicting effort-only update was not removed");
  assert.deepEqual(once.input[0], { type: "configuration_update", text: "keep this update" });
  assert.deepEqual(once.input[1], { type: "configuration_update", instructions: "keep instructions" });
  assert.equal(JSON.stringify(once.input).includes("deadline"), false, "effort update was converted into a deadline renewal");
  assert.equal(JSON.stringify(once.input).includes("effort"), false);

  const fastOnly = applyGatewayRouteControls({
    model: "x", stream: true, reasoning: { effort: "high", summary: "auto" }, service_tier: "priority", ultrafast: true,
  }, { route: routeControls, api: "openai-responses", controls: { fast: true, persistent: false } });
  assert.equal(fastOnly.fast, true);
  assert.equal(fastOnly.service_tier, undefined);
  assert.equal(fastOnly.ultrafast, undefined);
  assert.equal(fastOnly.reasoning.effort, undefined);
  assert.equal(fastOnly.reasoning.summary, "auto");
  assert.equal("deadline" in fastOnly.reasoning, false);
  console.log("  persistent rewrite and effort update cleanup ok");
}

console.log("gateway controls smoke: persistent replay preserves temporal items in order across tool continuation");
{
  const harness = createHarness();
  harness.setControls(false, true);
  const output = [
    { type: "reasoning", id: "rs_1", encrypted_content: "enc-1", summary: [{ type: "summary_text", text: "thinking" }] },
    { type: "reasoning_deadline", id: "rd_1", deadline: "2026-12-19T00:00:00Z" },
    { type: "message", id: "msg_replay", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking." }] },
    { type: "current_time_reminder", id: "ctr_1", text: "2026-12-18T23:00:00Z" },
    { type: "function_call", id: "fc_replay", call_id: "call_replay", name: "read", arguments: "{\"path\":\"notes.txt\"}" },
    { type: "clock_call", id: "clock_1", call_id: "clock_call_1", tool: "clock" },
    { type: "clock_call_output", id: "clo_1", call_id: "clock_call_1", output: "2026-12-18T23:00:01Z" },
  ];
  function outputSse(id, items) {
    const events = [["", { type: "response.created", response: { id } }]];
    items.forEach((item, index) => {
      events.push(["", { type: "response.output_item.added", output_index: index, item }]);
      if (item.type === "message") {
        events.push(["", { type: "response.output_text.delta", output_index: index, delta: item.content[0].text }]);
      }
      if (item.type === "function_call") {
        events.push(["", { type: "response.function_call_arguments.delta", output_index: index, delta: item.arguments }]);
      }
      events.push(["", { type: "response.output_item.done", output_index: index, item }]);
    });
    events.push(["", { type: "response.completed", response: { id, status: "completed", output: items, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]);
    return frames(events);
  }
  harness.simulator.setInference((call) => {
    const input = Array.isArray(call.body.input) ? call.body.input : [];
    if (input.some((item) => item?.type === "function_call_output")) {
      return sse([responsesSse({ text: "after tool", id: "resp_replay_2" })], { "x-request-id": "req-replay-2" });
    }
    return sse([outputSse("resp_replay_1", output)], { "x-request-id": "req-replay-1" });
  });
  const first = await harness.run("route-controls", systemContext([user("read notes")], [toolDef]));
  assert.equal(first.last.type, "done");
  assert.equal(first.last.message.stopReason, "toolUse");
  const stored = first.last.message[GATEWAY_REPLAY_FIELD];
  assert.equal(Array.isArray(stored), true, "unknown output items were not attached to the assistant message");
  assert.deepEqual(stored.map((record) => record.item.type), ["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);
  const storedRoute = first.last.message[GATEWAY_REPLAY_ROUTE_FIELD];
  assert.equal(sameGatewayRouteIdentity(storedRoute, harness.identityFor("route-controls")), true, "replay items were not bound to the originating route");
  const toolCall = first.last.message.content.find((block) => block.type === "toolCall");
  assert.deepEqual(toolCall, { type: "toolCall", id: "call_replay|fc_replay", name: "read", arguments: { path: "notes.txt" } });
  const assistantMessage = first.last.message;
  const toolResult = { role: "toolResult", toolCallId: "call_replay|fc_replay", toolName: "read", content: [{ type: "text", text: "notes-body" }], isError: false, timestamp: 4 };
  const second = await harness.run("route-controls", systemContext([user("read notes"), assistantMessage, toolResult], [toolDef]));
  assert.equal(second.last.type, "done");
  assert.equal(second.last.message.stopReason, "stop");
  const body = second.requests.at(-1).body;
  assert.deepEqual(body.reasoning?.experimental, { persistent: { deadline: "24h", clock: { type: "hosted" } } });
  assert.equal(body.reasoning?.effort, undefined);
  const inputItems = body.input;
  const indexOfId = (id) => inputItems.findIndex((item) => item?.id === id);
  const orderedIds = ["rs_1", "rd_1", "msg_replay", "ctr_1", "fc_replay", "clock_1", "clo_1"];
  const positions = orderedIds.map(indexOfId);
  assert.equal(positions.every((position) => position >= 0), true, `missing replay items: ${JSON.stringify(positions)}`);
  for (let index = 1; index < positions.length; index += 1) {
    assert.equal(positions[index - 1] < positions[index], true, `replay order changed: ${JSON.stringify(positions)}`);
  }
  const reasoningItem = inputItems[positions[0]];
  assert.equal(reasoningItem.encrypted_content, "enc-1", "encrypted reasoning was not preserved");
  assert.equal(inputItems[positions[2]].phase, "commentary", "message phase was lost");
  const functionCallOutput = inputItems.findIndex((item) => item?.type === "function_call_output" && item?.call_id === "call_replay");
  assert.equal(functionCallOutput > positions[6], true, "tool result did not follow the preserved assistant output");
  const serialized = JSON.stringify(inputItems);
  assert.equal(serialized.split("clock_call_output").length - 1, 1, "replay item duplicated");
  const deadlineItems = inputItems.filter((item) => item?.type === "reasoning_deadline");
  assert.equal(deadlineItems.length, 1, "deadline item duplicated or missing after tool continuation");
  assert.equal(deadlineItems[0].id, "rd_1");
  assert.equal(deadlineItems[0].deadline, "2026-12-19T00:00:00Z", "tool continuation changed the original deadline");
  assert.equal(inputItems.filter((item) => item?.type === "clock_call").length, 1);
  assert.equal(inputItems.filter((item) => item?.type === "clock_call_output").length, 1);

  harness.setControlsForRoute("route-controls-b", false, true);
  const crossRoute = await harness.run("route-controls-b", systemContext([user("read notes"), assistantMessage, toolResult], [toolDef]));
  assert.equal(crossRoute.last.type, "done");
  const crossBody = crossRoute.requests.at(-1).body;
  assert.deepEqual(crossBody.reasoning?.experimental, { persistent: { deadline: "24h", clock: { type: "hosted" } } });
  const crossSerialized = JSON.stringify(crossBody.input);
  for (const id of ["rd_1", "ctr_1", "clock_1", "clo_1"]) {
    assert.equal(crossSerialized.includes(id), false, `route A temporal item ${id} leaked into route B replay`);
  }
  assert.equal(crossSerialized.includes("reasoning_deadline"), false, "route A deadline item leaked into route B replay");
  assert.equal(crossSerialized.includes("clock_call"), false, "route A clock item leaked into route B replay");
  console.log("  persistent replay across tool continuation ok");
}

console.log("gateway controls smoke: persistent expiry ends incomplete without renewal or new generation");
{
  const harness = createHarness();
  harness.setControls(false, true);
  harness.simulator.setInference(() => sse([responsesSse({
    text: "partial before deadline",
    id: "resp_expired",
    status: "incomplete",
    incomplete: "reasoning_deadline_exceeded",
    output: [],
  })], { "x-request-id": "req-expired" }));
  const run = await harness.run("route-controls", systemContext([user("persistent expiring")], [toolDef]), { reasoning: "high" });
  assert.equal(run.last.type, "error");
  assert.equal(run.requests.length, 1, "expiry launched a new generation");
  const message = run.last.error;
  assertNonRetryableMessage(message.errorMessage, "persistent expiry");
  assert.match(message.errorMessage, /incomplete/);
  assert.match(message.errorMessage, /reasoning_deadline_exceeded/);
  assert.match(message.errorMessage, /persistent reasoning deadline expired/);
  assert.deepEqual(message.content, [], "expiry left fabricated content");
  const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
  assert.equal(diagnostic.phase, "incomplete");
  assert.equal(diagnostic.code, "reasoning_deadline_exceeded");
  assert.equal(diagnostic.recovery.retryable, false);
  assert.equal(diagnostic.recovery.automatic, false);
  assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
  const expiredRequest = run.requests.at(-1);
  assert.deepEqual(expiredRequest.body.reasoning?.experimental, { persistent: { deadline: "24h", clock: { type: "hosted" } } });
  assert.equal(expiredRequest.body.reasoning?.effort, undefined);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(harness.simulator.inferenceRequests().length, 1, "expiry retried after the response");
  const paths = harness.simulator.requests().map((entry) => entry.path);
  assert.equal(paths.some((entry) => /cancel|jobs|requests/.test(entry)), false, "expiry triggered a cancellation operation");
  console.log("  persistent expiry handling ok");
}

console.log("gateway controls smoke: partial response or another session never cancels an unrelated request");
{
  const simulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_A, profile: IDENTITY_A, providers, routes }] });
  const harnessA = createHarness({ simulator });
  const harnessB = createHarness({ simulator });
  harnessA.setControls(false, true);
  harnessB.setControls(false, true);
  const gate = createGate();
  simulator.setInference((call) => {
    const text = JSON.stringify(call.body.input ?? call.body.messages ?? "");
    if (text.includes("session A long")) {
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(frames([
            ["", { type: "response.created", response: { id: "resp_session_a" } }],
            ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_a", role: "assistant", content: [] } }],
            ["", { type: "response.output_text.delta", output_index: 0, delta: "A-part" }],
          ])));
          await gate.promise;
          controller.enqueue(encoder.encode(frames([
            ["", { type: "response.output_text.delta", output_index: 0, delta: "A-done" }],
            ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_a", role: "assistant", content: [{ type: "output_text", text: "A-partA-done" }] } }],
            ["", { type: "response.completed", response: { id: "resp_session_a", status: "completed", output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } }],
          ])));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "req-session-a" } });
    }
    if (text.includes("session B partial")) {
      return sse([frames([
        ["", { type: "response.created", response: { id: "resp_session_b" } }],
        ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_b", role: "assistant", content: [] } }],
        ["", { type: "response.output_text.delta", output_index: 0, delta: "B-part" }],
      ])], { "x-request-id": "req-session-b" });
    }
    return sse([responsesSse({ text: "unexpected" })]);
  });
  let aSettled = false;
  const runA = harnessA.run("route-controls", systemContext([user("session A long")], [toolDef]), { reasoning: "medium" })
    .then((result) => { aSettled = true; return result; });
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && simulator.inferenceRequests().length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(simulator.inferenceRequests().length, 1, "session A request was not started");
  const runB = await harnessB.run("route-controls", systemContext([user("session B partial")], [toolDef]), { reasoning: "medium" });
  assert.equal(runB.last.type, "error");
  assert.match(runB.last.error.errorMessage, /incomplete_response/);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(aSettled, false, "session B failure cancelled or settled session A");
  gate.release();
  const resultA = await runA;
  assert.equal(resultA.last.type, "done", "session A was cancelled by session B");
  assert.equal(resultA.last.message.stopReason, "stop");
  assert.equal(resultA.last.message.content.map((block) => block.text).join(""), "A-partA-done");
  assert.equal(simulator.inferenceRequests().length, 2);
  const paths = simulator.requests().map((entry) => entry.path);
  assert.equal(paths.some((entry) => /cancel|jobs|requests/.test(entry)), false, "another session triggered a cancellation operation");
  console.log("  partial response and session isolation ok");
}

console.log("gateway controls smoke: PASS");
