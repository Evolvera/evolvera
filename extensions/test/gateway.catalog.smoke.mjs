import assert from "node:assert/strict";
import path from "node:path";
import { establishIsolation, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const sdk = await import(new URL(`file://${sdkRoot}/dist/index.js`).href);
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { GatewayClient, GatewayError, GATEWAY_CATALOG_MAX_PAGE_ITEMS, GATEWAY_CATALOG_MAX_RESPONSE_BYTES } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { GatewayCatalogStore, projectGatewayCatalog, gatewayRouteModelId, GATEWAY_CATALOG_COMPATIBILITY } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
const { createGatewayExtension, GATEWAY_EXTENSION_COMPATIBILITY } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const tokenA = "synthetic-catalog-token-a";
const tokenB = "synthetic-catalog-token-b";
const profileA = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const profileB = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };

function clientFor(simulator, credential, fetchImpl) {
  return new GatewayClient({
    baseUrl: ORIGIN,
    credentials: { async resolve() { return credential; } },
    fetchImpl: fetchImpl ?? simulator.fetch,
  });
}

const routeClaudeDirect = {
  route_id: "route-anthropic-a1", provider: "anthropic", model: "claude-sonnet-5-5", name: "Claude Sonnet 5.5",
  operation: "messages", context: 200000, max_output: 8192, input: ["text", "image"],
  efforts: ["low", "medium", "high", "xhigh", "max"], fast: false, persistent: false,
  tools: "confirmed", streaming: "confirmed", tiers: ["standard"], cache_read: "confirmed", cache_write: "unknown",
  limits: { maxInputTokens: 180000 },
};
const routeClaudeOpenRouter = {
  route_id: "route-openrouter-o1", provider: "openrouter", model: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5",
  operation: "chat-completions", context: 1000000, max_output: 32000, input: ["text", "image"],
  efforts: ["minimal", "low", "medium", "high"], fast: true, persistent: false,
};
const routeOpenAi = {
  route_id: "route-openai-r1", provider: "openai", model: "gpt-6.3-astra", name: "GPT-6.3 Astra",
  operation: "responses", context: 1050000, max_output: 128000, input: ["text", "image"],
  efforts: ["low", "medium", "high", "xhigh", "max"], fast: false, persistent: true,
};
const routeImage = {
  route_id: "route-openai-img", provider: "openai", model: "gpt-image-x", operation: "image",
  context: 32000, max_output: 4000, input: ["text"], efforts: [], fast: false, persistent: false,
};
const routeAgent = {
  route_id: "route-cursor-agent", provider: "cursor", model: "cloud-agent", operation: "agent",
  context: 128000, max_output: 8000, input: ["text"], efforts: [], fast: false, persistent: false,
};
const providersA = [
  { id: "anthropic", health: "healthy", operations: ["messages"] },
  { id: "openrouter", health: "healthy", operations: ["chat-completions"] },
  { id: "openai", health: "healthy", operations: ["responses", "image"] },
  { id: "cursor", health: "healthy", operations: ["agent"] },
];
const routesA = [routeClaudeDirect, routeClaudeOpenRouter, routeOpenAi, routeImage, routeAgent];

function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function withInterceptor(baseFetch, intercept) {
  return async (input, init) => {
    const url = String(input);
    const override = await intercept(url, init);
    if (override) return override;
    return baseFetch(input, init);
  };
}

console.log("gateway catalog smoke: projection");
{
  const projection = projectGatewayCatalog([
    routeClaudeDirect,
    routeClaudeOpenRouter,
    routeOpenAi,
    { ...routeClaudeDirect, route_id: "route-anthropic-a2" },
    routeImage,
    routeAgent,
    { ...routeOpenAi, route_id: "route-off", status: "deprecated" },
    { ...routeOpenAi, route_id: "route-audio", input: ["audio"] },
    { ...routeOpenAi, route_id: "route-chat", provider: "openrouter", operation: "chat-completions", name: undefined, variant: "Preview", efforts: [] },
    { ...routeOpenAi, route_id: "route-weird-effort", provider: "openrouter", operation: "chat-completions", name: "Weird", efforts: ["custom-high"] },
  ], { origin: ORIGIN });
  const byRoute = new Map(projection.models.map((model) => [model.route.route_id, model]));
  const direct = byRoute.get(routeClaudeDirect.route_id);
  const openrouter = byRoute.get(routeClaudeOpenRouter.route_id);
  const openai = byRoute.get(routeOpenAi.route_id);
  const account2 = byRoute.get("route-anthropic-a2");
  assert.ok(direct && openrouter && openai && account2);
  assert.equal(gatewayRouteModelId(routeClaudeDirect), "anthropic/messages/route-anthropic-a1");
  assert.equal(gatewayRouteModelId(routeClaudeOpenRouter), "openrouter/chat-completions/route-openrouter-o1");
  assert.equal(direct.id, "anthropic/messages/route-anthropic-a1");
  assert.equal(openrouter.id, "openrouter/chat-completions/route-openrouter-o1");
  assert.notEqual(direct.id, openrouter.id, "Claude direto and Claude via OpenRouter collided");
  assert.notEqual(direct.id, account2.id, "same physical model in two accounts collided");
  assert.equal(new Set(projection.models.map((model) => model.id)).size, projection.models.length);
  assert.equal(direct.provider, "gateway");
  assert.equal(direct.api, "anthropic-messages");
  assert.equal(direct.baseUrl, ORIGIN);
  assert.equal(direct.name, "Claude Sonnet 5.5");
  assert.equal(direct.route.model, "claude-sonnet-5-5");
  assert.notEqual(direct.name, direct.id);
  assert.equal(direct.contextWindow, 200000);
  assert.equal(direct.maxTokens, 8192);
  assert.deepEqual(direct.input, ["text", "image"]);
  assert.equal(direct.reasoning, true);
  assert.deepEqual(direct.thinkingLevelMap, { off: "off", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
  assert.equal(direct.compat, undefined);
  const adaptive = projectGatewayCatalog([{ ...routeClaudeDirect, limits: { thinking_adaptive: true } }], { origin: ORIGIN }).models[0];
  assert.deepEqual(adaptive.compat, { forceAdaptiveThinking: true });
  const otherApi = projectGatewayCatalog([{ ...routeClaudeOpenRouter, limits: { thinking_adaptive: true } }], { origin: ORIGIN }).models[0];
  assert.equal(otherApi.compat, undefined);
  assert.deepEqual(direct.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(direct.route.fast, false);
  assert.equal(direct.route.persistent, false);
  assert.equal(openrouter.api, "openai-completions");
  assert.equal(openrouter.route.fast, true);
  assert.equal(openrouter.thinkingLevelMap.xhigh, null);
  assert.equal(openrouter.thinkingLevelMap.max, null);
  assert.equal(openrouter.thinkingLevelMap.minimal, "minimal");
  assert.equal(openai.api, "openai-responses");
  assert.equal(openai.route.persistent, true);
  const byId = new Map(projection.models.map((model) => [model.id, model]));
  const chatNoEffort = byId.get("openrouter/chat-completions/route-chat");
  assert.ok(chatNoEffort);
  assert.equal(chatNoEffort.reasoning, false);
  assert.equal(chatNoEffort.thinkingLevelMap, undefined);
  assert.equal(chatNoEffort.name, "gpt-6.3-astra (Preview)");
  assert.equal(chatNoEffort.route.model, "gpt-6.3-astra");
  const weird = byId.get("openrouter/chat-completions/route-weird-effort");
  assert.ok(weird);
  assert.equal(weird.reasoning, false, "unconfirmed effort labels must not advertise thinking");
  const excluded = new Map(projection.excluded.map((entry) => [entry.route_id, entry]));
  assert.match(excluded.get("route-openai-img").reason, /Image operation/);
  assert.match(excluded.get("route-cursor-agent").reason, /Agent operation is not a chat model/);
  assert.match(excluded.get("route-off").reason, /deprecated/);
  assert.match(excluded.get("route-audio").reason, /No PI-supported input modality/);
  assert.ok(excluded.get("route-openai-img") && excluded.get("route-cursor-agent") && excluded.get("route-off") && excluded.get("route-audio"));
  assert.equal(projection.excluded.some((entry) => entry.route_id === routeClaudeDirect.route_id), false);
  assert.match(GATEWAY_CATALOG_COMPATIBILITY.notProjected.price, /not a free price/);
  assert.match(GATEWAY_CATALOG_COMPATIBILITY.unconfirmed, /not invented/);
  assert.deepEqual([...GATEWAY_EXTENSION_COMPATIBILITY.compatibility.chatOperations], ["responses", "messages", "chat-completions", "chat"]);
  assert.throws(() => projectGatewayCatalog([routeClaudeDirect, { ...routeClaudeDirect }], { origin: ORIGIN }), /duplicate route identity/);
  const audioOnly = projection.excluded.find((entry) => entry.route_id === "route-audio");
  assert.ok(audioOnly);
  console.log("  ok");
}

console.log("gateway catalog smoke: client pagination, generation and scope");
{
  assert.equal(sdk.VERSION, "1.5.0");
  const simulator = createGatewaySimulator({
    pageSize: 2,
    accounts: [
      { credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-a1" },
      { credential: tokenB, profile: profileB, providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], routes: [{ ...routeClaudeDirect, route_id: "route-anthropic-b1" }], revision: "rev-b1" },
    ],
  });
  const client = clientFor(simulator, tokenA);
  const providers = await client.listProviders();
  assert.equal(providers.revision, "rev-a1");
  assert.deepEqual(providers.value.map((provider) => provider.id), ["anthropic", "openrouter", "openai", "cursor"]);
  const providerPages = simulator.requests().filter((request) => request.path.startsWith("/v1/providers"));
  assert.equal(providerPages.length >= 2, true, "provider pagination was not exercised");
  assert.equal(providerPages.at(-1).path.includes("cursor="), true);
  assert.equal(providerPages.every((request) => request.authorization === `Bearer ${tokenA}`), true);
  const modelsResult = await client.listModels();
  assert.equal(modelsResult.revision, "rev-a1");
  assert.equal(modelsResult.value.items.length, routesA.length);
  assert.equal(modelsResult.value.next_cursor, null);
  const modelPages = simulator.requests().filter((request) => request.path.startsWith("/v1/models"));
  assert.equal(modelPages.length >= 3, true, "model pagination was not exercised");
  assert.equal(modelPages.at(-1).path.includes("cursor="), true);
  assert.equal(modelsResult.value.items.every((route) => route.route_id === routeClaudeDirect.route_id || routesA.some((entry) => entry.route_id === route.route_id)), true);
  // Conditional requests answer 304 for the same profile and revision.
  const providersAgain = await client.listProviders({ etag: providers.etag });
  assert.equal(providersAgain.notModified, true);
  const modelsAgain = await client.listModels({ etag: modelsResult.etag });
  assert.equal(modelsAgain.notModified, true);
  assert.equal(simulator.requests().at(-1).ifNoneMatch, modelsResult.etag);
  assert.equal(simulator.requests().at(-1).status, 304);
  console.log("  pagination/etag ok");

  // Revision change mid-pagination is rejected as an invalid contract.
  const mismatchFetch = clientFor(simulator, tokenA, async (input) => {
    const url = String(input);
    if (url.includes("/v1/providers")) return Response.json({ revision: "rev-1", providers: providersA, next_cursor: null });
    const cursor = url.includes("cursor=");
    return Response.json({ revision: cursor ? "rev-2" : "rev-1", items: cursor ? [routeOpenAi] : [routeClaudeDirect], next_cursor: cursor ? null : "next" });
  });
  await mismatchFetch.listProviders();
  await assert.rejects(mismatchFetch.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /revision during pagination/.test(error.message));

  // Cursor that does not advance is rejected.
  let cursorCalls = 0;
  const stuckFetch = clientFor(simulator, tokenA, async (input) => {
    const url = String(input);
    if (url.includes("/v1/providers")) return Response.json({ revision: "rev-1", providers: providersA, next_cursor: null });
    cursorCalls += 1;
    return Response.json({ revision: "rev-1", items: [cursorCalls === 1 ? routeClaudeDirect : routeOpenAi], next_cursor: "same-cursor" });
  });
  await stuckFetch.listProviders();
  await assert.rejects(stuckFetch.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /did not advance/.test(error.message));

  // A route whose operation is absent from /v1/providers is a scope violation.
  const scopeFetch = clientFor(simulator, tokenA, async (input) => {
    const url = String(input);
    if (url.includes("/v1/providers")) return Response.json({ revision: "rev-1", providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], next_cursor: null });
    return Response.json({ revision: "rev-1", items: [routeOpenAi], next_cursor: null });
  });
  await scopeFetch.listProviders();
  await assert.rejects(scopeFetch.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /not authorized by \/v1\/providers/.test(error.message));

  // Repeated route across pages is deduplicated when identical and rejected when conflicting.
  const duplicateFetch = async (input) => {
    const url = String(input);
    if (url.includes("/v1/providers")) return Response.json({ revision: "rev-1", providers: providersA, next_cursor: null });
    return Response.json({ revision: "rev-1", items: [routeClaudeDirect], next_cursor: url.includes("cursor=") ? null : "next" });
  };
  const duplicateClient = clientFor(simulator, tokenA, duplicateFetch);
  await duplicateClient.listProviders();
  const duplicateModels = await duplicateClient.listModels();
  assert.equal(duplicateModels.value.items.length, 1);
  const conflictingFetch = async (input) => {
    const url = String(input);
    if (url.includes("/v1/providers")) return Response.json({ revision: "rev-1", providers: providersA, next_cursor: null });
    const cursor = url.includes("cursor=");
    return Response.json({ revision: "rev-1", items: [cursor ? { ...routeClaudeDirect, name: "Different" } : routeClaudeDirect], next_cursor: cursor ? null : "next" });
  };
  const conflictingClient = clientFor(simulator, tokenA, conflictingFetch);
  await conflictingClient.listProviders();
  await assert.rejects(conflictingClient.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /conflicting content/.test(error.message));
  console.log("  generation/scope/dedupe ok");

  // Private ETag: another person's validator returns that person's 200 catalog, never 304.
  const clientB = clientFor(simulator, tokenB);
  await clientB.listProviders();
  const modelsB = await clientB.listModels();
  assert.notEqual(modelsB.etag, modelsResult.etag);
  assert.equal(modelsB.value.items.length, 1);
  assert.equal(modelsB.value.items[0].route_id, "route-anthropic-b1");
  const crossResult = await clientB.listModels({ etag: modelsResult.etag });
  assert.equal(crossResult.notModified, undefined);
  assert.equal(crossResult.value.items[0].route_id, "route-anthropic-b1");
  assert.equal(simulator.requests().at(-1).ifNoneMatch, modelsResult.etag);
  assert.equal(simulator.requests().at(-1).status, 200);
  assert.equal(crossResult.value.items.some((route) => route.route_id === routeClaudeDirect.route_id), false);
  console.log("  private etag ok");

  // 304 only after reauthorization: a revoked credential gets 401 even with a matching ETag.
  const beforeRevoke = createGatewaySimulator({
    pageSize: 10,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-a1" }],
  });
  const revokeClient = clientFor(beforeRevoke, tokenA);
  await revokeClient.listProviders();
  const validModels = await revokeClient.listModels();
  beforeRevoke.revoke(tokenA);
  await assert.rejects(revokeClient.listModels({ etag: validModels.etag }), (error) => error instanceof GatewayError && error.code === "unauthorized" && error.status === 401);
  assert.equal(beforeRevoke.requests().at(-1).status, 401);
  assert.equal(beforeRevoke.requests().at(-1).ifNoneMatch, validModels.etag);
  console.log("  reauthorization-before-304 ok");

  // Stale cursor after a revision change is reported as catalog_cursor_stale.
  const cursorSimulator = createGatewaySimulator({
    pageSize: 1,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-c1" }],
  });
  const firstModelsPage = await (await cursorSimulator.fetch(`${ORIGIN}/v1/models`, {
    headers: { authorization: `Bearer ${tokenA}` },
  })).json();
  assert.ok(firstModelsPage.next_cursor);
  const staleFetch = await cursorSimulator.fetch(`${ORIGIN}/v1/models?cursor=${encodeURIComponent(firstModelsPage.next_cursor)}`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  cursorSimulator.setCatalog(tokenA, { revision: "rev-c2" });
  const staleResponse = await cursorSimulator.fetch(`${ORIGIN}/v1/models?cursor=${encodeURIComponent(firstModelsPage.next_cursor)}`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(staleResponse.status, 409);
  const staleBody = await staleResponse.json();
  assert.equal(staleBody.error, "catalog_cursor_stale");
  assert.equal(staleFetch.status, 200);
  console.log("  stale cursor ok");
}

console.log("gateway catalog smoke: store discovery, revisions and generations");
{
  const profileKeyA = { origin: ORIGIN, account: "a".repeat(64), credential: tokenA };
  const profileKeyB = { origin: ORIGIN, account: "b".repeat(64), credential: tokenB };
  const newRoute = {
    route_id: "route-refuseless-n1", provider: "refuseless", model: "kimi-k3.1-pro-abliterated", name: "Kimi K3.1 Pro Abliterated",
    operation: "chat-completions", context: 256000, max_output: 32000, input: ["text"], efforts: ["low", "medium"], fast: false, persistent: false,
  };
  const providersA2 = [...providersA, { id: "refuseless", health: "healthy", operations: ["chat-completions"] }];
  const simulator = createGatewaySimulator({
    pageSize: 2,
    accounts: [
      { credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-a1" },
      { credential: tokenB, profile: profileB, providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], routes: [{ ...routeClaudeDirect, route_id: "route-anthropic-b1" }], revision: "rev-b1" },
    ],
  });
  const store = new GatewayCatalogStore();
  let active = true;
  let clock = 500;
  const discover = (client, profile, extra = {}) => store.discover({
    client,
    profile,
    signal: new AbortController().signal,
    isProfileActive: () => active,
    now: () => clock++,
    ...extra,
  });
  const clientA = clientFor(simulator, tokenA);
  const first = await discover(clientA, profileKeyA);
  assert.equal(first.status, "updated");
  assert.equal(first.snapshot.revision, "rev-a1");
  assert.deepEqual(first.snapshot.models.map((model) => model.route.route_id).sort(), [routeClaudeDirect.route_id, routeClaudeOpenRouter.route_id, routeOpenAi.route_id].sort());
  assert.equal(first.snapshot.excluded.length, 2);
  assert.equal(first.snapshot.providers.length, 4);
  assert.equal(store.current, undefined, "snapshot published before commit");
  store.commit(first.snapshot);
  assert.equal(store.current.revision, "rev-a1");
  assert.equal(store.models().length, 3);

  // Repeated query: ETag answered 304, no duplicates and no extra snapshot.
  const requestMark = simulator.requests().length;
  const second = await discover(clientA, profileKeyA);
  assert.equal(second.status, "not-modified");
  assert.equal(second.revision, "rev-a1");
  assert.equal(store.models().length, 3);
  const repeatedRequests = simulator.requests().slice(requestMark);
  const conditionalModels = repeatedRequests.filter((request) => request.path === "/v1/models");
  assert.equal(conditionalModels.length, 1);
  assert.ok(conditionalModels[0].ifNoneMatch);
  assert.equal(conditionalModels[0].status, 304);
  assert.equal(repeatedRequests.some((request) => request.path.startsWith("/v1/models?")), false);

  // New revision adds a route and removes another; surviving routes keep stable identity.
  simulator.setCatalog(tokenA, { revision: "rev-a2", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, newRoute] });
  const third = await discover(clientA, profileKeyA);
  assert.equal(third.status, "updated");
  assert.equal(third.snapshot.revision, "rev-a2");
  assert.deepEqual(third.snapshot.models.map((model) => model.id).sort(), [
    gatewayRouteModelId(routeClaudeDirect),
    gatewayRouteModelId(routeClaudeOpenRouter),
    gatewayRouteModelId(newRoute),
  ].sort());
  assert.equal(third.snapshot.models.some((model) => model.route.route_id === routeOpenAi.route_id), false, "removed route remained in the snapshot");
  store.commit(third.snapshot);
  const idsAfterRevision = store.models().map((model) => model.id);
  assert.equal(idsAfterRevision.includes(gatewayRouteModelId(routeClaudeDirect)), true);
  assert.equal(idsAfterRevision.includes(gatewayRouteModelId(routeClaudeOpenRouter)), true);
  assert.equal(store.models().length, 3, "revision refresh duplicated records");
  const fourth = await discover(clientA, profileKeyA);
  assert.equal(fourth.status, "not-modified");

  // A page failure keeps the last complete valid snapshot.
  const extraRoute = { ...newRoute, route_id: "route-refuseless-n2", model: "kimi-k3.1-pro" };
  simulator.setCatalog(tokenA, { revision: "rev-a3", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, newRoute, extraRoute] });
  let failCursor = true;
  const failingClient = clientFor(simulator, tokenA, withInterceptor(simulator.fetch, async (url) => {
    if (failCursor && url.includes("/v1/models?cursor=")) {
      return Response.json({ error: { code: "upstream_error", message: "synthetic page failure", retryable: true } }, { status: 500 });
    }
    return undefined;
  }));
  await assert.rejects(discover(failingClient, profileKeyA), (error) => error instanceof GatewayError && error.status === 500);
  assert.equal(store.current.revision, "rev-a2", "page failure replaced the valid snapshot");
  assert.equal(store.models().length, 3);
  failCursor = false;
  const recovered = await discover(clientA, profileKeyA);
  assert.equal(recovered.status, "updated");
  assert.equal(recovered.snapshot.revision, "rev-a3");
  assert.equal(recovered.snapshot.models.length, 4);
  store.commit(recovered.snapshot);
  assert.equal(store.models().length, 4);

  // Logout clears private ETags for that profile: next discovery revalidates with a full 200.
  store.invalidate({ clearSnapshot: true, account: profileKeyA.account, origin: profileKeyA.origin });
  assert.equal(store.current, undefined);
  const requestMarkAfterLogout = simulator.requests().length;
  const afterLogout = await discover(clientA, profileKeyA);
  assert.equal(afterLogout.status, "updated");
  const logoutRequests = simulator.requests().slice(requestMarkAfterLogout).filter((request) => request.path === "/v1/models");
  assert.equal(logoutRequests[0].ifNoneMatch, null);
  assert.equal(logoutRequests[0].status, 200);
  store.commit(afterLogout.snapshot);

  // Profile switch: another person's request never sends the previous person's ETag and sees only its own catalog.
  active = true;
  const clientB = clientFor(simulator, tokenB);
  const switchMark = simulator.requests().length;
  const switched = await discover(clientB, profileKeyB);
  assert.equal(switched.status, "updated");
  assert.equal(switched.snapshot.profile.account, profileKeyB.account);
  assert.deepEqual(switched.snapshot.models.map((model) => model.route.route_id), ["route-anthropic-b1"]);
  const switchRequests = simulator.requests().slice(switchMark);
  assert.equal(switchRequests.every((request) => request.ifNoneMatch === null), true);
  assert.equal(switchRequests.every((request) => request.authorization === `Bearer ${tokenB}`), true);
  store.commit(switched.snapshot);
  assert.equal(store.models().some((model) => model.route.provider === "openai"), false);
  console.log("  snapshot/revision/etag/profile ok");

  // Late response after logout is discarded by generation.
  const lateSimulator = createGatewaySimulator({
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter], revision: "rev-late-1" }],
  });
  const lateStore = new GatewayCatalogStore();
  const baseClient = clientFor(lateSimulator, tokenA);
  const initial = await lateStore.discover({ client: baseClient, profile: profileKeyA, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(initial.status, "updated");
  lateStore.commit(initial.snapshot);
  lateSimulator.setCatalog(tokenA, { revision: "rev-late-2", routes: [routeClaudeDirect, routeClaudeOpenRouter, newRoute] });
  const gate = createGate();
  let entered = false;
  let resolveEntered;
  const enteredPromise = new Promise((resolve) => { resolveEntered = resolve; });
  const lateClient = clientFor(lateSimulator, tokenA, withInterceptor(lateSimulator.fetch, async (input, init) => {
    const url = String(input);
    if (!entered && url === `${ORIGIN}/v1/models`) {
      entered = true;
      resolveEntered();
      await gate.promise;
      return lateSimulator.fetch(input, { ...init, signal: undefined });
    }
    return undefined;
  }));
  const pendingLate = lateStore.discover({ client: lateClient, profile: profileKeyA, signal: new AbortController().signal, isProfileActive: () => true });
  await enteredPromise;
  lateStore.invalidate({ clearSnapshot: true, account: profileKeyA.account, origin: profileKeyA.origin });
  assert.equal(lateStore.current, undefined);
  gate.release();
  const lateOutcome = await pendingLate;
  assert.equal(lateOutcome.status, "stale");
  assert.equal(lateOutcome.snapshot, undefined);
  assert.equal(lateStore.current, undefined, "late response published after logout");
  assert.equal(lateStore.models().length, 0);
  console.log("  late logout discard ok");

  // Serialized generations: an older in-flight discovery cannot overwrite a newer one.
  const serialSimulator = createGatewaySimulator({
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA2, routes: [routeClaudeDirect], revision: "rev-s1" }],
  });
  const serialStore = new GatewayCatalogStore();
  serialSimulator.setCatalog(tokenA, { revision: "rev-s2", routes: [routeClaudeDirect, routeClaudeOpenRouter] });
  const serialGate = createGate();
  let serialEntered = false;
  let resolveSerialEntered;
  const serialEnteredPromise = new Promise((resolve) => { resolveSerialEntered = resolve; });
  const slowClient = clientFor(serialSimulator, tokenA, withInterceptor(serialSimulator.fetch, async (input, init) => {
    const url = String(input);
    if (!serialEntered && url === `${ORIGIN}/v1/models`) {
      serialEntered = true;
      resolveSerialEntered();
      await serialGate.promise;
      return serialSimulator.fetch(input, { ...init, signal: undefined });
    }
    return undefined;
  }));
  const slowDiscovery = serialStore.discover({ client: slowClient, profile: profileKeyA, signal: new AbortController().signal, isProfileActive: () => true });
  await serialEnteredPromise;
  serialSimulator.setCatalog(tokenA, { revision: "rev-s3", routes: [routeClaudeDirect, routeClaudeOpenRouter, newRoute] });
  const fastClient = clientFor(serialSimulator, tokenA);
  const fastOutcome = await serialStore.discover({ client: fastClient, profile: profileKeyA, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(fastOutcome.status, "updated");
  assert.equal(fastOutcome.snapshot.revision, "rev-s3");
  serialStore.commit(fastOutcome.snapshot);
  serialGate.release();
  const slowOutcome = await slowDiscovery;
  assert.equal(slowOutcome.status, "stale");
  assert.equal(serialStore.current.revision, "rev-s3");
  assert.equal(serialStore.models().length, 3);
  console.log("  serialized generations ok");
}

console.log("gateway catalog smoke: provider publication and authorization");
{
  const profile = { origin: ORIGIN, account: "c".repeat(64), credential: tokenA };
  const events = { unauthorized: 0, forbidden: 0, active: true, profile };
  const store = new GatewayCatalogStore();
  let simulator = createGatewaySimulator({
    pageSize: 2,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-p1" }],
  });
  let fetchOverride;
  const host = {
    catalog: store,
    async activeProfile() { return events.profile; },
    isProfileActive(candidate) {
      return events.active && !!events.profile && events.profile.account === candidate.account && events.profile.origin === candidate.origin;
    },
    clientFor(candidate) { return clientFor(simulator, candidate.credential, fetchOverride ?? simulator.fetch); },
    async onUnauthorized(_error, candidate) {
      events.unauthorized += 1;
      store.invalidate({ clearSnapshot: true, account: candidate.account, origin: candidate.origin });
      events.profile = undefined;
    },
    async onForbidden(_error, candidate) {
      events.forbidden += 1;
      store.invalidate({ clearSnapshot: true, account: candidate.account, origin: candidate.origin });
    },
  };
  const provider = createGatewayProvider(host);
  assert.equal(provider.id, "gateway");
  assert.equal(provider.name, "Gateway");
  assert.deepEqual(await provider.auth.apiKey.check(), { type: "api_key", source: "Gateway device credential" });
  const resolved = await provider.auth.apiKey.resolve();
  assert.equal(resolved.auth.apiKey, tokenA);
  assert.equal(resolved.auth.baseUrl, ORIGIN);
  assert.equal(resolved.env.PI_GATEWAY_PROFILE, profile.account);
  assert.deepEqual(provider.getModels(), []);

  const refreshContext = (overrides = {}) => {
    const publications = [];
    const credential = "credential" in overrides
      ? overrides.credential
      : { type: "api_key", key: tokenA, env: { PI_GATEWAY_PROFILE: profile.account, PI_GATEWAY_ORIGIN: ORIGIN } };
    return {
      publications,
      context: {
        credential,
        allowNetwork: overrides.allowNetwork ?? true,
        force: true,
        signal: overrides.signal ?? new AbortController().signal,
        publish: async (publication) => {
          publications.push(publication);
          publication.update?.();
          return true;
        },
      },
    };
  };
  const first = refreshContext();
  await provider.refreshModels(first.context);
  assert.equal(first.publications.length, 1);
  assert.equal(store.current.revision, "rev-p1");
  assert.equal(provider.getModels().length, 3);

  let mark = simulator.requests().length;
  await provider.refreshModels(refreshContext({ allowNetwork: false }).context);
  await provider.refreshModels(refreshContext({
    credential: { type: "api_key", key: "synthetic-other", env: { PI_GATEWAY_PROFILE: profile.account, PI_GATEWAY_ORIGIN: ORIGIN } },
  }).context);
  await provider.refreshModels(refreshContext({
    credential: { type: "api_key", key: tokenA, env: { PI_GATEWAY_PROFILE: "d".repeat(64), PI_GATEWAY_ORIGIN: ORIGIN } },
  }).context);
  assert.equal(simulator.requests().length, mark, "mismatched credential or offline restore touched the network");

  const repeat = refreshContext();
  await provider.refreshModels(repeat.context);
  assert.equal(repeat.publications.length, 0);
  assert.equal(provider.getModels().length, 3);

  const extraOpenAi = { ...routeOpenAi, route_id: "route-openai-r2" };
  simulator.setCatalog(tokenA, { revision: "rev-p2", providers: providersA, routes: [...routesA, extraOpenAi] });
  fetchOverride = withInterceptor(simulator.fetch, async (url) => {
    if (url.includes("/v1/models?cursor=")) {
      return Response.json({ error: { code: "upstream_error", message: "synthetic page failure", retryable: true } }, { status: 500 });
    }
    return undefined;
  });
  await assert.rejects(provider.refreshModels(refreshContext().context), (error) => error instanceof GatewayError && error.status === 500);
  assert.equal(store.current.revision, "rev-p1");
  assert.equal(provider.getModels().length, 3);
  fetchOverride = undefined;

  mark = simulator.requests().length;
  const streamEvents = [];
  for await (const event of provider.streamSimple(provider.getModels()[0])) streamEvents.push(event);
  assert.equal(streamEvents.length, 1);
  assert.equal(streamEvents[0].type, "error");
  assert.equal(streamEvents[0].error.stopReason, "error");
  assert.match(streamEvents[0].error.errorMessage, /requires a request transcript/);
  assert.match(streamEvents[0].error.errorMessage, /No request was sent/);
  assert.equal(streamEvents[0].error.usage.input, 0);
  assert.equal(simulator.requests().length, mark, "model selection or incomplete inference call sent a request");

  simulator.revoke(tokenA);
  await assert.rejects(provider.refreshModels(refreshContext().context), (error) => error instanceof GatewayError && error.code === "unauthorized");
  assert.equal(events.unauthorized, 1);
  assert.equal(store.current, undefined);
  assert.equal(provider.getModels().length, 0);
  assert.equal(await provider.auth.apiKey.check(), undefined);
  assert.equal(await provider.auth.apiKey.resolve(), undefined);

  events.profile = profile;
  events.active = true;
  simulator = createGatewaySimulator({
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA, routes: routesA, revision: "rev-f1" }],
  });
  await provider.refreshModels(refreshContext().context);
  assert.equal(provider.getModels().length, 3);
  fetchOverride = async (input) => String(input).includes("/v1/providers")
    ? Response.json({ error: { code: "forbidden", message: "synthetic-private-denied", retryable: false } }, { status: 403 })
    : simulator.fetch(input);
  await assert.rejects(provider.refreshModels(refreshContext().context), (error) => error instanceof GatewayError && error.code === "forbidden");
  assert.equal(events.forbidden, 1);
  assert.equal(store.current, undefined);
  assert.equal(provider.getModels().length, 0);
  console.log("  provider ok");
}

console.log("gateway catalog smoke: late response after profile switch");
{
  const profileKeyA = { origin: ORIGIN, account: "e".repeat(64), credential: tokenA };
  const profileKeyB = { origin: ORIGIN, account: "f".repeat(64), credential: tokenB };
  const simulator = createGatewaySimulator({
    accounts: [
      { credential: tokenA, profile: profileA, providers: providersA, routes: [routeClaudeDirect], revision: "rev-sw-1" },
      { credential: tokenB, profile: profileB, providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], routes: [{ ...routeClaudeDirect, route_id: "route-anthropic-b1" }], revision: "rev-sw-b1" },
    ],
  });
  const store = new GatewayCatalogStore();
  let activeProfile = profileKeyA;
  const discover = (client, profile) => store.discover({
    client,
    profile,
    signal: new AbortController().signal,
    isProfileActive: () => activeProfile.account === profile.account,
  });
  const clientA = clientFor(simulator, tokenA);
  const firstA = await discover(clientA, profileKeyA);
  assert.equal(firstA.status, "updated");
  store.commit(firstA.snapshot);
  simulator.setCatalog(tokenA, { revision: "rev-sw-2", routes: [routeClaudeDirect, routeClaudeOpenRouter] });
  const gate = createGate();
  let entered = false;
  let resolveEntered;
  const enteredPromise = new Promise((resolve) => { resolveEntered = resolve; });
  const slowClient = clientFor(simulator, tokenA, withInterceptor(simulator.fetch, async (input, init) => {
    if (!entered && String(input) === `${ORIGIN}/v1/models`) {
      entered = true;
      resolveEntered();
      await gate.promise;
      return simulator.fetch(input, { ...init, signal: undefined });
    }
    return undefined;
  }));
  const lateA = discover(slowClient, profileKeyA);
  await enteredPromise;
  activeProfile = profileKeyB;
  store.invalidate({ clearSnapshot: true, account: profileKeyA.account, origin: profileKeyA.origin });
  const switched = await discover(clientFor(simulator, tokenB), profileKeyB);
  assert.equal(switched.status, "updated");
  store.commit(switched.snapshot);
  gate.release();
  const lateOutcome = await lateA;
  assert.equal(lateOutcome.status, "stale");
  assert.equal(lateOutcome.snapshot, undefined);
  assert.equal(store.current.profile.account, profileKeyB.account);
  assert.deepEqual(store.models().map((model) => model.route.route_id), ["route-anthropic-b1"]);
  assert.equal(store.models().some((model) => model.route.route_id === routeClaudeDirect.route_id), false, "late response from the previous person reappeared");
  console.log("  late profile switch discard ok");
}

console.log("gateway catalog smoke: pagination bounds");
{
  const profileKey = { origin: ORIGIN, account: "9".repeat(64), credential: tokenA };
  const makeRoutes = (count) => Array.from({ length: count }, (_, index) => ({ ...routeClaudeDirect, route_id: `route-bound-${index}` }));
  const manyProviders = Array.from({ length: 201 }, (_, index) => ({ id: `provider-bound-${index}`, health: "healthy", operations: ["chat"] }));
  const providersBound = [{ id: "anthropic", health: "healthy", operations: ["messages"] }];

  // Cursor cycle A->B->A in providers is a contract error and keeps the previous snapshot.
  const cycleSim = createGatewaySimulator({
    accounts: [{ credential: tokenA, profile: profileA, providers: providersA, routes: [routeClaudeDirect, routeClaudeOpenRouter, routeOpenAi], revision: "rev-cycle-1" }],
  });
  const store = new GatewayCatalogStore();
  const goodClient = clientFor(cycleSim, tokenA);
  const seeded = await store.discover({ client: goodClient, profile: profileKey, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(seeded.status, "updated");
  store.commit(seeded.snapshot);
  const cycleProvidersFetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/v1/providers")) {
      const cursor = new URL(url).searchParams.get("cursor");
      const next = cursor === null ? "cursor-A" : cursor === "cursor-A" ? "cursor-B" : "cursor-A";
      return Response.json({ revision: "rev-cycle-2", providers: providersA, next_cursor: next });
    }
    return cycleSim.fetch(input, init);
  };
  await assert.rejects(
    store.discover({ client: clientFor(cycleSim, tokenA, cycleProvidersFetch), profile: profileKey, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /repeated a cursor/.test(error.message) && /did not advance/.test(error.message),
  );
  assert.equal(store.current.revision, "rev-cycle-1");
  assert.equal(store.models().length, 3);
  assert.equal(store.outcome.status, "updated");

  // Cursor cycle A->B->A in models is a contract error and keeps the previous snapshot.
  const cycleModelsFetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/v1/models")) {
      const cursor = new URL(url).searchParams.get("cursor");
      const route = cursor === "cursor-B" ? routeClaudeOpenRouter : routeClaudeDirect;
      const next = cursor === null ? "cursor-A" : cursor === "cursor-A" ? "cursor-B" : "cursor-A";
      return Response.json({ revision: "rev-cycle-2", items: [route], next_cursor: next });
    }
    return cycleSim.fetch(input, init);
  };
  const cycleModelsClient = clientFor(cycleSim, tokenA, cycleModelsFetch);
  await cycleModelsClient.listProviders();
  await assert.rejects(cycleModelsClient.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /repeated a cursor/.test(error.message));
  await assert.rejects(
    store.discover({ client: clientFor(cycleSim, tokenA, cycleModelsFetch), profile: profileKey, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /repeated a cursor/.test(error.message),
  );
  assert.equal(store.current.revision, "rev-cycle-1");
  assert.equal(store.models().length, 3);
  // Private ETag of the preserved snapshot is still valid.
  const afterCycle = await store.discover({ client: goodClient, profile: profileKey, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(afterCycle.status, "not-modified");
  console.log("  cursor cycles ok");

  // Never-ending cursor hits the documented page limit for models and providers.
  const pageLimitSim = createGatewaySimulator({
    pageSize: 1,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersBound, routes: [routeClaudeDirect], revision: "rev-pages-base" }],
  });
  const pageProfile = { origin: ORIGIN, account: "8".repeat(64), credential: tokenA };
  const pageStore = new GatewayCatalogStore();
  const pageSeeded = await pageStore.discover({ client: clientFor(pageLimitSim, tokenA), profile: pageProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(pageSeeded.status, "updated");
  pageStore.commit(pageSeeded.snapshot);
  pageLimitSim.setCatalog(tokenA, { revision: "rev-pages-big", routes: makeRoutes(201) });
  const pageLimitClient = clientFor(pageLimitSim, tokenA);
  await pageLimitClient.listProviders();
  await assert.rejects(pageLimitClient.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 200 pages/.test(error.message));
  await assert.rejects(
    pageStore.discover({ client: clientFor(pageLimitSim, tokenA), profile: pageProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 200 pages/.test(error.message),
  );
  assert.equal(pageStore.current.revision, "rev-pages-base");
  assert.equal(pageStore.models().length, 1);

  const providerPageSim = createGatewaySimulator({
    pageSize: 1,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersBound, routes: [], revision: "rev-provider-pages-base" }],
  });
  const providerPageStore = new GatewayCatalogStore();
  const providerSeeded = await providerPageStore.discover({ client: clientFor(providerPageSim, tokenA), profile: pageProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(providerSeeded.status, "updated");
  providerPageStore.commit(providerSeeded.snapshot);
  providerPageSim.setCatalog(tokenA, { revision: "rev-provider-pages-big", providers: manyProviders });
  await assert.rejects(clientFor(providerPageSim, tokenA).listProviders(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 200 pages/.test(error.message));
  await assert.rejects(
    providerPageStore.discover({ client: clientFor(providerPageSim, tokenA), profile: pageProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 200 pages/.test(error.message),
  );
  assert.equal(providerPageStore.current.revision, "rev-provider-pages-base");
  assert.equal(providerPageStore.models().length, 0);
  console.log("  page limit ok");

  // Accumulated items above the documented limit are rejected for models and providers.
  const itemProfile = { origin: ORIGIN, account: "7".repeat(64), credential: tokenA };
  const itemSim = createGatewaySimulator({
    pageSize: 2_000,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersBound, routes: [routeClaudeDirect], revision: "rev-items-base" }],
  });
  const itemStore = new GatewayCatalogStore();
  const itemSeeded = await itemStore.discover({ client: clientFor(itemSim, tokenA), profile: itemProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(itemSeeded.status, "updated");
  itemStore.commit(itemSeeded.snapshot);
  itemSim.setCatalog(tokenA, { revision: "rev-items-big", routes: makeRoutes(20_001) });
  const itemClient = clientFor(itemSim, tokenA);
  await itemClient.listProviders();
  await assert.rejects(itemClient.listModels(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 20000 items/.test(error.message));
  await assert.rejects(
    itemStore.discover({ client: clientFor(itemSim, tokenA), profile: itemProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 20000 items/.test(error.message),
  );
  assert.equal(itemStore.current.revision, "rev-items-base");
  assert.equal(itemStore.models().length, 1);

  const manyItemProviders = Array.from({ length: 20_001 }, (_, index) => ({ id: `provider-item-${index}`, health: "healthy", operations: ["chat"] }));
  const itemProviderSim = createGatewaySimulator({
    pageSize: 2_000,
    accounts: [{ credential: tokenA, profile: profileA, providers: providersBound, routes: [routeClaudeDirect], revision: "rev-provider-items-base" }],
  });
  const itemProviderStore = new GatewayCatalogStore();
  const itemProviderSeeded = await itemProviderStore.discover({ client: clientFor(itemProviderSim, tokenA), profile: itemProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(itemProviderSeeded.status, "updated");
  itemProviderStore.commit(itemProviderSeeded.snapshot);
  itemProviderSim.setCatalog(tokenA, { revision: "rev-provider-items-big", providers: manyItemProviders });
  await assert.rejects(clientFor(itemProviderSim, tokenA).listProviders(), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 20000 items/.test(error.message));
  await assert.rejects(
    itemProviderStore.discover({ client: clientFor(itemProviderSim, tokenA), profile: itemProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 20000 items/.test(error.message),
  );
  assert.equal(itemProviderStore.current.revision, "rev-provider-items-base");
  assert.equal(itemProviderStore.models().length, 1);
  console.log("  item limit ok");
}

console.log("gateway catalog smoke: late authorization errors after profile switch");
{
  const origin = "https://gateway.synthetic.invalid";
  const savedGatewayUrl = process.env.PI_GATEWAY_URL;
  const savedAllowed = process.env.PI_GATEWAY_ALLOWED_ORIGINS;
  process.env.PI_GATEWAY_URL = origin;
  delete process.env.PI_GATEWAY_ALLOWED_ORIGINS;

  const lateProfileA = { origin, account: "1".repeat(64), credential: tokenA };
  const lateProfileB = { origin, account: "2".repeat(64), credential: tokenB };
  const routeB = { ...routeClaudeDirect, route_id: "route-anthropic-b9" };

  function createMemoryVault() {
    const store = new Map();
    return {
      store,
      async read(service, account) { return store.get(`${service}:${account}`); },
      async write(service, account, value) { store.set(`${service}:${account}`, value); },
      async remove(service, account) { store.delete(`${service}:${account}`); },
    };
  }

  function createHarness(simulator) {
    const vault = createMemoryVault();
    const handlers = new Map();
    const control = { handler: async () => undefined };
    let provider;
    const api = {
      registerCommand(name, command) { handlers.set(`command:${name}`, command); },
      on(name, handler) { handlers.set(`event:${name}`, handler); },
      registerProvider(value) { provider = value; },
    };
    const fetchImpl = async (input, init) => {
      const override = await control.handler(String(input), init);
      if (override) return override;
      return simulator.fetch(input, init);
    };
    createGatewayExtension({ vault, fetchImpl })(api);
    const notices = [];
    const state = { secret: tokenA };
    const registryCalls = [];
    const ctx = {
      hasUI: true,
      mode: "tui",
      sessionManager: { getSessionId() { return "synthetic-session-late"; } },
      ui: {
        async input() { return undefined; },
        async confirm() { return true; },
        async custom(factory) {
          let result;
          const component = factory({}, { fg(_color, value) { return value; } }, {
            matches(data, action) {
              if (action === "tui.select.confirm") return data === "\r";
              if (action === "tui.select.cancel") return data === "\u001b";
              return false;
            },
          }, (value) => { result = value; });
          component.handleInput(state.secret);
          component.handleInput("\r");
          return result;
        },
        notify(message, type) { notices.push({ message, type }); },
      },
    };
    ctx.modelRegistry = {
      async refresh(options = {}) {
        const errors = new Map();
        const resolved = await provider.auth.apiKey.resolve();
        const credential = resolved ? { type: "api_key", key: resolved.auth.apiKey, env: resolved.env } : undefined;
        const signal = options.signal ?? new AbortController().signal;
        const call = { options, signal, aborted: false, errors };
        registryCalls.push(call);
        try {
          await provider.refreshModels({
            credential,
            allowNetwork: options.allowNetwork ?? true,
            force: options.force,
            signal,
            publish: async (publication) => { publication.update?.(); return true; },
          });
        } catch (error) {
          errors.set("gateway", error);
        }
        call.aborted = signal.aborted;
        return { aborted: signal.aborted, errors };
      },
    };
    const command = (args) => handlers.get("command:gateway").handler(args, ctx);
    const login = (token) => {
      state.secret = token;
      return command("login");
    };
    const refresh = () => command("refresh");
    const start = async () => {
      await handlers.get("event:session_start")(undefined, ctx);
    };
    return { vault, control, provider: () => provider, ctx, state, notices, registryCalls, login, refresh, start };
  }

  function createLateSimulator() {
    return createGatewaySimulator({
      accounts: [
        { credential: tokenA, profile: profileA, providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], routes: [routeClaudeDirect], revision: "rev-late-a1" },
        { credential: tokenB, profile: profileB, providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }], routes: [routeB], revision: "rev-late-b1" },
      ],
    });
  }

  for (const lateStatus of [401, 403]) {
    const simulator = createLateSimulator();
    const harness = createHarness(simulator);
    await harness.start();
    await harness.login(tokenA);
    assert.deepEqual(harness.provider().getModels().map((model) => model.id), ["anthropic/messages/route-anthropic-a1"]);
    const gateA = createGate();
    const gateB = createGate();
    let enteredA = false;
    let resolveEnteredA;
    const enteredAPromise = new Promise((resolve) => { resolveEnteredA = resolve; });
    let enteredB = false;
    let resolveEnteredB;
    const enteredBPromise = new Promise((resolve) => { resolveEnteredB = resolve; });
    harness.control.handler = async (url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (!enteredA && url === `${origin}/v1/providers` && authorization === `Bearer ${tokenA}`) {
        enteredA = true;
        resolveEnteredA();
        await gateA.promise;
        return Response.json({ error: { code: lateStatus === 401 ? "unauthorized" : "forbidden", message: "synthetic late failure", retryable: false } }, { status: lateStatus });
      }
      if (!enteredB && url === `${origin}/v1/models` && authorization === `Bearer ${tokenB}`) {
        enteredB = true;
        resolveEnteredB();
        await gateB.promise;
        return simulator.fetch(url, { ...init, signal: undefined });
      }
      return undefined;
    };
    const refreshA = harness.refresh();
    await enteredAPromise;
    const loginB = harness.login(tokenB);
    await enteredBPromise;
    const bCall = harness.registryCalls.at(-1);
    const callsBeforeLate = harness.registryCalls.length;
    assert.equal(callsBeforeLate, 3);
    assert.equal(bCall.signal.aborted, false);
    const drafts = [...harness.vault.store.entries()];
    assert.equal(drafts.some(([, value]) => value === tokenB), true, "profile B credential missing during its refresh");
    gateA.release();
    await refreshA;
    assert.equal(bCall.signal.aborted, false, `late ${lateStatus} aborted the active refresh of the new profile`);
    assert.equal(harness.registryCalls.length, callsBeforeLate, `late ${lateStatus} triggered another provider refresh`);
    assert.equal(harness.provider().getModels().length, 0, "profile B catalog was published by the late profile A error");
    assert.equal([...harness.vault.store.entries()].some(([, value]) => value === tokenB), true, `late ${lateStatus} cleared profile B credential`);
    assert.equal(harness.state.secret, tokenB);
    gateB.release();
    await loginB;
    assert.deepEqual(harness.provider().getModels().map((model) => model.id), ["anthropic/messages/route-anthropic-b9"], `late ${lateStatus} broke profile B publication`);
    assert.equal(harness.notices.some((notice) => /rejected the device credential|permission denied|gateway models were removed/i.test(notice.message)), false, `late ${lateStatus} notified the new profile`);
    harness.control.handler = async () => undefined;
    const mark = simulator.requests().length;
    await harness.refresh();
    const after = simulator.requests().slice(mark);
    assert.equal(after.length, 2);
    assert.equal(after.every((record) => record.ifNoneMatch !== null && record.status === 304), true, `late ${lateStatus} destroyed the private ETag of the new profile`);
    assert.match(harness.notices.at(-1).message, /Gateway catalog unchanged \(revision rev-late-b1, 1 model\(s\)\)/);
    assert.equal([...harness.vault.store.entries()].some(([, value]) => value === tokenB), true);
    console.log(`  late ${lateStatus} after switch ok`);
  }

  // Legitimate 401 for the active profile still removes models, clears validators and credential.
  {
    const simulator = createLateSimulator();
    const harness = createHarness(simulator);
    await harness.start();
    await harness.login(tokenB);
    assert.deepEqual(harness.provider().getModels().map((model) => model.id), ["anthropic/messages/route-anthropic-b9"]);
    simulator.revoke(tokenB);
    const mark = simulator.requests().length;
    await harness.refresh();
    const records = simulator.requests().slice(mark);
    assert.equal(records.length, 1);
    assert.ok(records[0].ifNoneMatch, "legitimate revocation did not send the cached ETag");
    assert.equal(records[0].status, 401);
    assert.equal(harness.provider().getModels().length, 0, "legitimate 401 kept gateway models");
    assert.equal(harness.notices.some((notice) => /rejected the device credential/.test(notice.message)), true);
    assert.equal(harness.notices.some((notice) => /gateway models were removed/.test(notice.message)), true);
    assert.equal([...harness.vault.store.entries()].some(([, value]) => value === tokenB), false, "legitimate 401 kept the local credential");
    const noticesBefore = harness.notices.length;
    await harness.refresh();
    const configure = harness.notices.slice(noticesBefore).map((notice) => notice.message).join("\n");
    assert.match(configure, /Configure a Gateway device credential/);
    console.log("  active-profile 401 ok");
  }

  // Legitimate 403 for the active profile removes models but keeps the local credential.
  {
    const simulator = createLateSimulator();
    const harness = createHarness(simulator);
    await harness.start();
    await harness.login(tokenB);
    assert.deepEqual(harness.provider().getModels().map((model) => model.id), ["anthropic/messages/route-anthropic-b9"]);
    harness.control.handler = async (url) => url === `${origin}/v1/providers`
      ? Response.json({ error: { code: "forbidden", message: "synthetic permission denied", retryable: false } }, { status: 403 })
      : undefined;
    await harness.refresh();
    assert.equal(harness.provider().getModels().length, 0, "legitimate 403 kept gateway models");
    assert.equal(harness.notices.some((notice) => /permission denied; gateway models were removed/.test(notice.message)), true);
    assert.equal(harness.notices.some((notice) => /\[forbidden\]/.test(notice.message)), true);
    assert.equal([...harness.vault.store.entries()].some(([, value]) => value === tokenB), true, "legitimate 403 removed the local credential");
    harness.control.handler = async () => undefined;
    await harness.refresh();
    assert.deepEqual(harness.provider().getModels().map((model) => model.id), ["anthropic/messages/route-anthropic-b9"]);
    console.log("  active-profile 403 ok");
  }

  if (savedGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
  else process.env.PI_GATEWAY_URL = savedGatewayUrl;
  if (savedAllowed === undefined) delete process.env.PI_GATEWAY_ALLOWED_ORIGINS;
  else process.env.PI_GATEWAY_ALLOWED_ORIGINS = savedAllowed;
}

console.log("gateway catalog smoke: catalog response size and page item bounds");
{
  const profileKey = { origin: ORIGIN, account: "6".repeat(64), credential: tokenA };
  const baseProviders = [{ id: "anthropic", health: "healthy", operations: ["messages"] }];
  const baseRoutes = [routeClaudeDirect];
  const simulator = createGatewaySimulator({
    accounts: [{ credential: tokenA, profile: profileA, providers: baseProviders, routes: baseRoutes, revision: "rev-size-base" }],
  });
  const store = new GatewayCatalogStore();
  const discoverWith = (client) => store.discover({ client, profile: profileKey, signal: new AbortController().signal, isProfileActive: () => true });
  const seeded = await discoverWith(clientFor(simulator, tokenA));
  assert.equal(seeded.status, "updated");
  store.commit(seeded.snapshot);
  const baselineIds = store.models().map((model) => model.id);
  assert.deepEqual(baselineIds, ["anthropic/messages/route-anthropic-a1"]);

  const assertSnapshotAndEtag = async () => {
    assert.equal(store.current.revision, "rev-size-base");
    assert.deepEqual(store.models().map((model) => model.id), baselineIds);
    simulator.setCatalog(tokenA, { revision: "rev-size-base", providers: baseProviders, routes: baseRoutes });
    const mark = simulator.requests().length;
    const next = await discoverWith(clientFor(simulator, tokenA));
    assert.equal(next.status, "not-modified");
    const requests = simulator.requests().slice(mark);
    assert.equal(requests.length, 2);
    assert.equal(requests.every((record) => record.ifNoneMatch !== null && record.status === 304), true, "private ETag was lost after a rejected catalog response");
  };

  const hugeName = "x".repeat(GATEWAY_CATALOG_MAX_RESPONSE_BYTES + 65_536);
  const maxBytesPattern = /exceeded the maximum of 8388608 bytes/;

  // Models body above the byte cap, streamed without Content-Length.
  simulator.setCatalog(tokenA, { revision: "rev-size-models", routes: [{ ...routeClaudeDirect, name: hugeName }] });
  await assert.rejects(
    discoverWith(clientFor(simulator, tokenA)),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && maxBytesPattern.test(error.message),
  );
  await assertSnapshotAndEtag();

  // Models body with a Content-Length above the byte cap.
  simulator.setCatalog(tokenA, { revision: "rev-size-models", routes: [{ ...routeClaudeDirect, name: hugeName }] });
  const declaredModelsFetch = async (input, init) => {
    const response = await simulator.fetch(input, init);
    if (String(input).includes("/v1/models")) {
      const headers = new Headers(response.headers);
      headers.set("content-length", String(GATEWAY_CATALOG_MAX_RESPONSE_BYTES + 1));
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  };
  await assert.rejects(
    discoverWith(clientFor(simulator, tokenA, declaredModelsFetch)),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && maxBytesPattern.test(error.message),
  );
  await assertSnapshotAndEtag();

  // Providers body above the byte cap, streamed without Content-Length.
  simulator.setCatalog(tokenA, { revision: "rev-size-providers", providers: [{ ...baseProviders[0], name: hugeName }] });
  await assert.rejects(
    discoverWith(clientFor(simulator, tokenA)),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && maxBytesPattern.test(error.message),
  );
  await assertSnapshotAndEtag();

  // Providers body with a Content-Length above the byte cap.
  simulator.setCatalog(tokenA, { revision: "rev-size-providers", providers: [{ ...baseProviders[0], name: hugeName }] });
  const declaredProvidersFetch = async (input, init) => {
    const response = await simulator.fetch(input, init);
    if (String(input).includes("/v1/providers")) {
      const headers = new Headers(response.headers);
      headers.set("content-length", String(GATEWAY_CATALOG_MAX_RESPONSE_BYTES + 1));
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  };
  await assert.rejects(
    discoverWith(clientFor(simulator, tokenA, declaredProvidersFetch)),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && maxBytesPattern.test(error.message),
  );
  await assertSnapshotAndEtag();
  console.log("  byte limit ok");

  // Models page above the per-page item limit, rejected before mapping.
  const manyPageRoutes = Array.from({ length: GATEWAY_CATALOG_MAX_PAGE_ITEMS + 1 }, (_, index) => ({ ...routeClaudeDirect, route_id: `route-page-${index}` }));
  const pageModelsSim = createGatewaySimulator({
    pageSize: GATEWAY_CATALOG_MAX_PAGE_ITEMS + 1,
    accounts: [{ credential: tokenA, profile: profileA, providers: baseProviders, routes: baseRoutes, revision: "rev-page-models-base" }],
  });
  const pageModelsStore = new GatewayCatalogStore();
  const pageModelsProfile = { origin: ORIGIN, account: "5".repeat(64), credential: tokenA };
  const pageModelsSeeded = await pageModelsStore.discover({ client: clientFor(pageModelsSim, tokenA), profile: pageModelsProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(pageModelsSeeded.status, "updated");
  pageModelsStore.commit(pageModelsSeeded.snapshot);
  pageModelsSim.setCatalog(tokenA, { revision: "rev-page-models-big", routes: manyPageRoutes });
  await assert.rejects(
    pageModelsStore.discover({ client: clientFor(pageModelsSim, tokenA), profile: pageModelsProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /Gateway model catalog page exceeded the maximum of 2000 items/.test(error.message),
  );
  assert.equal(pageModelsStore.current.revision, "rev-page-models-base");
  assert.deepEqual(pageModelsStore.models().map((model) => model.id), ["anthropic/messages/route-anthropic-a1"]);
  pageModelsSim.setCatalog(tokenA, { revision: "rev-page-models-base", providers: baseProviders, routes: baseRoutes });
  const pageModelsMark = pageModelsSim.requests().length;
  const pageModelsAfter = await pageModelsStore.discover({ client: clientFor(pageModelsSim, tokenA), profile: pageModelsProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(pageModelsAfter.status, "not-modified");
  assert.equal(pageModelsSim.requests().slice(pageModelsMark).every((record) => record.ifNoneMatch !== null && record.status === 304), true);

  // Providers page above the per-page item limit.
  const manyPageProviders = Array.from({ length: GATEWAY_CATALOG_MAX_PAGE_ITEMS + 1 }, (_, index) => ({ id: `provider-page-${index}`, health: "healthy", operations: ["chat"] }));
  const pageProvidersSim = createGatewaySimulator({
    pageSize: GATEWAY_CATALOG_MAX_PAGE_ITEMS + 1,
    accounts: [{ credential: tokenA, profile: profileA, providers: baseProviders, routes: baseRoutes, revision: "rev-page-providers-base" }],
  });
  const pageProvidersStore = new GatewayCatalogStore();
  const pageProvidersProfile = { origin: ORIGIN, account: "4".repeat(64), credential: tokenA };
  const pageProvidersSeeded = await pageProvidersStore.discover({ client: clientFor(pageProvidersSim, tokenA), profile: pageProvidersProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(pageProvidersSeeded.status, "updated");
  pageProvidersStore.commit(pageProvidersSeeded.snapshot);
  pageProvidersSim.setCatalog(tokenA, { revision: "rev-page-providers-big", providers: manyPageProviders });
  await assert.rejects(
    pageProvidersStore.discover({ client: clientFor(pageProvidersSim, tokenA), profile: pageProvidersProfile, signal: new AbortController().signal, isProfileActive: () => true }),
    (error) => error instanceof GatewayError && error.code === "invalid_contract" && /Gateway provider catalog page exceeded the maximum of 2000 items/.test(error.message),
  );
  assert.equal(pageProvidersStore.current.revision, "rev-page-providers-base");
  assert.equal(pageProvidersStore.models().length, 1);
  pageProvidersSim.setCatalog(tokenA, { revision: "rev-page-providers-base", providers: baseProviders, routes: baseRoutes });
  const pageProvidersMark = pageProvidersSim.requests().length;
  const pageProvidersAfter = await pageProvidersStore.discover({ client: clientFor(pageProvidersSim, tokenA), profile: pageProvidersProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(pageProvidersAfter.status, "not-modified");
  assert.equal(pageProvidersSim.requests().slice(pageProvidersMark).every((record) => record.ifNoneMatch !== null && record.status === 304), true);
  console.log("  page item limit ok");

  // Happy path: a large catalog within every limit still publishes.
  const largeRoutes = Array.from({ length: 1500 }, (_, index) => ({ ...routeClaudeDirect, route_id: `route-large-${index}` }));
  const largeProviders = [
    baseProviders[0],
    ...Array.from({ length: 1200 }, (_, index) => ({ id: `provider-large-${index}`, health: "healthy", operations: ["messages"] })),
  ];
  const largeSim = createGatewaySimulator({
    pageSize: 1000,
    accounts: [{ credential: tokenA, profile: profileA, providers: largeProviders, routes: largeRoutes, revision: "rev-large-ok" }],
  });
  const largeStore = new GatewayCatalogStore();
  const largeProfile = { origin: ORIGIN, account: "3".repeat(64), credential: tokenA };
  const large = await largeStore.discover({ client: clientFor(largeSim, tokenA), profile: largeProfile, signal: new AbortController().signal, isProfileActive: () => true });
  assert.equal(large.status, "updated");
  largeStore.commit(large.snapshot);
  assert.equal(largeStore.models().length, 1500);
  assert.equal(largeStore.current.providers.length, 1201);

  // Other endpoints are not subject to the catalog byte cap: /v1/me accepts a large profile.
  const hugeProfile = { ...profileA, huge: "x".repeat(GATEWAY_CATALOG_MAX_RESPONSE_BYTES + 1024) };
  const profileSim = createGatewaySimulator({ deviceCredential: tokenA, profile: hugeProfile, providers: baseProviders, routes: baseRoutes });
  const profileResult = await clientFor(profileSim, tokenA).readProfile();
  assert.equal(profileResult.value.huge.length, GATEWAY_CATALOG_MAX_RESPONSE_BYTES + 1024);
  console.log("  happy path and uncapped profile ok");
}

assert.equal(sandbox.startsWith("/"), true);
console.log("gateway catalog smoke: PASS");
