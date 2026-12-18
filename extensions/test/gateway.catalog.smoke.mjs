import assert from "node:assert/strict";
import path from "node:path";
import { establishIsolation, sandboxRoot } from "./lib/isolated-test.mjs";
import { loadJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const sdk = await import(new URL(`file://${sdkRoot}/dist/index.js`).href);
const { createJiti } = await loadJiti(import.meta.url);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { GatewayClient, GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { GatewayCatalogStore, projectGatewayCatalog, gatewayRouteModelId, GATEWAY_CATALOG_COMPATIBILITY } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
const { GATEWAY_EXTENSION_COMPATIBILITY } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));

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
  assert.match(streamEvents[0].error.errorMessage, /transport is not part of this catalog delivery/);
  assert.equal(streamEvents[0].error.usage.input, 0);
  assert.equal(simulator.requests().length, mark, "model selection or local transport error sent a request");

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

assert.equal(sandbox.startsWith("/"), true);
console.log("gateway catalog smoke: PASS");
