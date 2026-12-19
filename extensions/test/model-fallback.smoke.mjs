import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, "../..");
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const require = createRequire(import.meta.url);
const { createJiti } = require(path.join(sdkRoot, "node_modules/jiti/lib/jiti.cjs"));
const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(sdkRoot, "dist/index.js"),
    "@earendil-works/pi-ai/models": path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/models.js"),
  },
});
const { default: register, FALLBACK_CHAINS, decideFallbackRoute, classifyFallbackError, nextFallbackStep } =
  await jiti.import(path.join(root, "extensions/model-fallback.ts"));
const { DEEP_FAST_MODEL, DEEP_FAST_PROVIDER } = await jiti.import(path.join(root, "extensions/deep-fast.ts"));
const { VIRTUAL_MODEL_STATE_ENTRY } = await import(pathToFileURL(path.join(sdkRoot, "dist/index.js")));

assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "Monthly usage limit reached" }), "fallback");
assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "provider overloaded (503)" }), "fallback");
assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "Invalid or missing API key." }), "fallback", "a rejected credential must advance the chain");
assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "401 Unauthorized" }), "fallback");
assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "invalid_grant" }), "fallback");
assert.equal(classifyFallbackError({ stopReason: "error", errorMessage: "Prompt is too long: context overflow" }), "none");
assert.equal(classifyFallbackError({ stopReason: "aborted", errorMessage: "request aborted" }), "none");
const builderLastIndex = FALLBACK_CHAINS.builder.length - 1;
assert.equal(nextFallbackStep(FALLBACK_CHAINS.builder, builderLastIndex), builderLastIndex, "last step is clamped");

const state = { step: 0, runId: "u1" };
assert.deepEqual(decideFallbackRoute(FALLBACK_CHAINS.builder, { reason: "user", thinkingLevel: "high" }, "u1"), { step: 0, runId: "u1" });
assert.deepEqual(decideFallbackRoute(FALLBACK_CHAINS.builder, { reason: "user", thinkingLevel: "high", state: { step: 1, runId: "u1" } }, "fresh"), { step: 1, runId: "u1" }, "user requests stay on the advanced step");
assert.deepEqual(decideFallbackRoute(FALLBACK_CHAINS.builder, {
  reason: "retry", thinkingLevel: "high", state,
  failed: { model: { provider: "openai-codex", id: "gpt-6-luna" }, message: { stopReason: "error", errorMessage: "provider overloaded" } },
}, "u1"), { step: 1, runId: "u1" });
assert.deepEqual(decideFallbackRoute(FALLBACK_CHAINS.builder, {
  reason: "retry", thinkingLevel: "high", state,
  failed: { model: { provider: "openai-codex", id: "gpt-6-luna" }, message: { stopReason: "error", errorMessage: "Monthly usage limit reached" } },
}, "u1"), { step: 1, runId: "u1" });
assert.deepEqual(decideFallbackRoute(FALLBACK_CHAINS.builder, {
  reason: "retry", thinkingLevel: "high", state,
  failed: { model: { provider: "openai-codex", id: "gpt-6-luna" }, message: { stopReason: "error", errorMessage: "context window overflow" } },
}, "u1"), state, "context overflow does not advance during retry");

const models = new Map();
for (const chain of Object.values(FALLBACK_CHAINS)) {
  for (const step of chain) models.set(`${step.provider}/${step.model}`, {
    provider: step.provider, id: step.model, reasoning: true,
    thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  });
}
for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
  models.set(`anthropic/${id}`, {
    provider: "anthropic", id, reasoning: true,
    thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
  });
}
const virtualModels = new Map();
const handlers = new Map();
const appended = [];
const published = [];
let failEmit = false;
let registrations = 0;
const pi = {
  registerVirtualModel(model) { registrations++; virtualModels.set(`${model.provider}/${model.id}`, model); },
  on(name, handler) { handlers.set(name, handler); },
  appendEntry(type, data) { appended.push({ type: "custom", customType: type, data }); },
  events: { emit(channel, data) { if (failEmit) throw new Error("This extension ctx is stale"); published.push({ channel, data }); } },
};
register(pi);
assert.equal(virtualModels.size, 7, "all seven virtual chains register");
const initialRegistrations = registrations;
handlers.get("session_start")({}, {});
assert.equal(registrations, initialRegistrations + 7, "a live session reasserts ownership of every virtual router");
const selectModel = handlers.get("model_select");
selectModel({ model: { provider: "openai", id: "gpt-6.2-sol" } });
assert.equal(appended.length, 0, "selecting another model does not reset fallback state");
selectModel({ model: { provider: "fallback", id: "conductor" } });
assert.equal(appended.length, 1, "selecting a virtual model persists a reset");
assert.equal(appended[0].customType, VIRTUAL_MODEL_STATE_ENTRY);
assert.equal(appended[0].data.modelId, "conductor");
assert.equal(appended[0].data.state.step, 0);
// heavy is the one deliberate exception to "fallbacks mirror the primary effort": it keeps xhigh.
assert.deepEqual(FALLBACK_CHAINS.heavy.map(({ provider, model, level }) => ({ provider, model, level })), [
  { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "xhigh" },
  { provider: "openai-codex", model: "gpt-6.1-terra", level: "inherit" },
  { provider: "openai", model: "gpt-6.1-terra", level: "inherit" },
  { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "xhigh" },
  { provider: "anthropic", model: "claude-haiku-5-5", level: "xhigh" },
]);
assert.deepEqual(FALLBACK_CHAINS.builder.map(({ provider, model, level }) => ({ provider, model, level })), [
  { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
  { provider: "openai-codex", model: "gpt-6-luna", level: "inherit" },
  { provider: "openai", model: "gpt-6-luna", level: "inherit" },
  { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
  { provider: "anthropic", model: "claude-haiku-5-5", level: "inherit" },
]);
for (const [id, name, contextWindow, maxTokens] of [
  ["builder", "DeepSeek V4.1 Flash UltraFast", 1_000_000, 65_536],
  ["heavy", "DeepSeek V4.1 Flash UltraFast", 1_000_000, 65_536],
  ["sol", "GPT-6.2 Sol", 271_000, 128_000],
  ["terra", "GPT-6.1 Terra", 271_000, 128_000],
  ["luna", "GPT-6 Luna", 271_000, 128_000],
]) {
  const metadata = virtualModels.get(`fallback/${id}`);
  assert.equal(metadata.name, name, `${id} exposes its step-0 physical model name`);
  assert.equal(metadata.contextWindow, contextWindow);
  assert.equal(metadata.maxTokens, maxTokens);
  assert.deepEqual(metadata.input, ["text", "image"]);
}
for (const id of ["sol", "terra", "luna"]) {
  assert.deepEqual(FALLBACK_CHAINS[id].slice(0, 2).map(({ provider, model }) => ({ provider, model })), [
    { provider: "openai-codex", model: FALLBACK_CHAINS[id][1].model },
    { provider: "openai", model: FALLBACK_CHAINS[id][1].model },
  ], `${id} tries Codex before OpenAI for the same model`);
}
assert.deepEqual(FALLBACK_CHAINS.conductor.map(({ provider, model, level }) => ({ provider, model, level })), [
  { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
  { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
  { provider: "openai-codex", model: "gpt-6.2-sol", level: "inherit" },
  { provider: "openai", model: "gpt-6.2-sol", level: "inherit" },
]);
assert.equal(FALLBACK_CHAINS.conductor[2].level, "inherit", "the Codex fallback mirrors the requested effort");
const conductor = virtualModels.get("fallback/conductor");
const builder = virtualModels.get("fallback/builder");
const configuredProviders = new Set([...FALLBACK_CHAINS.conductor.map(({ provider }) => provider), "anthropic"]);
const registry = {
  find(provider, id) { return models.get(`${provider}/${id}`); },
  hasConfiguredAuth(model) { return configuredProviders.has(model.provider); },
};
const child = virtualModels.get("fallback/child");
assert.equal(child.contextWindow, 271_000);
const childRequest = { model: { provider: "fallback", id: "child" }, thinkingLevel: "medium", messages: [], reason: "user" };
const primary = child.route(childRequest, { modelRegistry: registry });
assert.deepEqual([primary.model.provider, primary.model.id, primary.thinkingLevel], ["refuseless", "deepseek-v4.1-flash-1214", "medium"]);
const retry = child.route({ ...childRequest, reason: "retry", state: primary.state,
  failed: { model: primary.model, message: { stopReason: "error", errorMessage: "provider overloaded (503)" } },
}, { modelRegistry: registry });
assert.deepEqual([retry.model.provider, retry.model.id, retry.thinkingLevel], ["openai", "gpt-6.1-terra", "medium"]);
assert.equal(FALLBACK_CHAINS.child.length, 2);
const conductorPrimary = conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, { modelRegistry: registry });
assert.equal(conductorPrimary.model.id, "deepseek/deepseek-v4.1-flash-ultrafast");
assert.equal(conductorPrimary.thinkingLevel, "high");
const conductorFallback = conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "continuation", state: { step: 1, runId: "u1" } }, { modelRegistry: registry });
assert.equal(conductorFallback.model.id, "deepseek-v4.1-flash-1214");
assert.equal(conductorFallback.thinkingLevel, "high");
configuredProviders.delete("refuseless");
configuredProviders.delete("opengateway");
const conductorSkipped = conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, { modelRegistry: registry });
assert.equal(conductorSkipped.model.id, "gpt-6.2-sol", "initial selection skips a credential-less provider");
assert.equal(conductorSkipped.state.step, 2, "the skipped step is not persisted");
assert.deepEqual(published.at(-1), {
  channel: "model-fallback:routed",
  data: { provider: "openai-codex", modelId: "gpt-6.2-sol" },
}, "the routed event reports the eligible step, not the skipped step");
const advancedSkipped = conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "retry", state: { step: 0, runId: "u1" }, failed: { model: { provider: "refuseless", id: "deepseek-v4.1-flash-1214" }, message: { stopReason: "error", errorMessage: "quota exceeded" } } }, { modelRegistry: registry });
assert.equal(advancedSkipped.model.id, "gpt-6.2-sol", "advance selection also skips credential-less providers");
assert.equal(advancedSkipped.state.step, 2);
const staleContext = { get modelRegistry() { throw new Error("This extension ctx is stale"); } };
assert.equal(conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, staleContext).model.id, "gpt-6.2-sol", "cached registry avoids rejecting a stale ctx getter");
failEmit = true;
assert.equal(conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, { modelRegistry: registry }).model.id, "gpt-6.2-sol", "stale routed-event emit is non-fatal");
failEmit = false;
configuredProviders.clear();
assert.throws(() => conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, { modelRegistry: registry }), /Fallback chain 'conductor' has no eligible step: opengateway\/deepseek\/deepseek-v4\.1-flash-ultrafast: provider has no configured credentials; refuseless\/deepseek-v4\.1-flash-1214: provider has no configured credentials; openai-codex\/gpt-6\.2-sol: provider has no configured credentials; openai\/gpt-6\.2-sol: provider has no configured credentials/);
configuredProviders.add("openai");
configuredProviders.add("openai-codex");
configuredProviders.add("refuseless");
const configuredPrimary = conductor.route({ model: { provider: "fallback", id: "conductor" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" }, { modelRegistry: registry });
assert.equal(configuredPrimary.model.id, "deepseek-v4.1-flash-1214", "a configured first step remains unchanged");
configuredProviders.add("anthropic");
configuredProviders.add("opengateway");
const baseRequest = { model: { provider: "fallback", id: "builder" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
const firstRoute = builder.route(baseRequest, { modelRegistry: registry });
assert.equal(firstRoute.model.id, "deepseek/deepseek-v4.1-flash-ultrafast");
assert.equal(firstRoute.thinkingLevel, "high");
assert.deepEqual(published.at(-1), {
  channel: "model-fallback:routed",
  data: { provider: "opengateway", modelId: "deepseek/deepseek-v4.1-flash-ultrafast" },
}, "the routed physical model is published for tier gating");
assert.deepEqual(Object.keys(published.at(-1).data).sort(), ["modelId", "provider"], "only provider and model id travel");
const fallbackRoute = builder.route({ ...baseRequest, reason: "continuation", state: firstRoute.state }, { modelRegistry: registry });
assert.equal(fallbackRoute.model.id, "deepseek/deepseek-v4.1-flash-ultrafast", "continuation stays on the cache-owning primary");
const solFallback = virtualModels.get("fallback/sol").route({ ...baseRequest, model: { provider: "fallback", id: "sol" }, reason: "retry", state: { step: 1, runId: "u1" }, failed: { model: { provider: "openai", id: "gpt-6.2-sol" }, message: { stopReason: "error", errorMessage: "quota exceeded" } } }, { modelRegistry: registry });
assert.equal(solFallback.model.id, "claude-opus-5-5");
assert.equal(solFallback.thinkingLevel, "high", "SDK clamp preserves supported adaptive high effort");
assert.deepEqual(published.at(-1).data, { provider: "anthropic", modelId: "claude-opus-5-5" }, "the advanced step publishes its own physical model");
const terraFallback = virtualModels.get("fallback/terra").route({ ...baseRequest, model: { provider: "fallback", id: "terra" }, reason: "continuation", state: { step: 3, runId: "u1" } }, { modelRegistry: registry });
assert.equal(terraFallback.model.id, "claude-sonnet-5-5");
assert.equal(terraFallback.thinkingLevel, "high", "missing level-map key uses Anthropic's native high effort");
assert.equal(published.every(({ channel }) => channel === "model-fallback:routed"), true, "the router publishes on a single channel");

for (const chainId of ["luna"]) {
  const chain = FALLBACK_CHAINS[chainId];
  assert.deepEqual(chain.map(({ provider, model, level }) => ({ provider, model, level })), [
    { provider: "openai-codex", model: "gpt-6-luna", level: "inherit" },
    { provider: "openai", model: "gpt-6-luna", level: "inherit" },
    { provider: "refuseless", model: "deepseek-v4.1-flash-1214", level: "high" },
    { provider: "opengateway", model: "deepseek/deepseek-v4.1-flash-ultrafast", level: "high" },
  ]);
  assert.equal(nextFallbackStep(chain, 0), 1);
  assert.equal(nextFallbackStep(chain, chain.length - 1), chain.length - 1, `${chainId} clamps at its final step`);
  const primaryRoute = virtualModels.get(`fallback/${chainId}`).route({
    ...baseRequest, model: { provider: "fallback", id: chainId }, reason: "user",
  }, { modelRegistry: registry });
  assert.equal(primaryRoute.model.id, "gpt-6-luna");
  assert.equal(primaryRoute.thinkingLevel, "high", "inherit uses the requested level on step zero");
  const fallbackRoute = virtualModels.get(`fallback/${chainId}`).route({
    ...baseRequest, model: { provider: "fallback", id: chainId }, reason: "continuation",
    state: { step: 2, runId: "u1" },
  }, { modelRegistry: registry });
  assert.equal(fallbackRoute.model.id, "deepseek-v4.1-flash-1214");
  assert.equal(fallbackRoute.thinkingLevel, "high", "inherit uses the requested level on fallback");
}

const settle = handlers.get("agent_before_settle");
const activeModel = { provider: "fallback", id: "builder" };
const activeStateEntry = { type: "custom", customType: VIRTUAL_MODEL_STATE_ENTRY, data: { provider: "fallback", modelId: "builder", state } };
const quotaBranch = [
  { type: "message", id: "u1", message: { role: "user", content: "work" } },
  activeStateEntry,
  { type: "message", id: "a1", message: { role: "assistant", provider: FALLBACK_CHAINS.builder[0].provider, model: FALLBACK_CHAINS.builder[0].model, stopReason: "error", errorMessage: "insufficient_quota" } },
];
const settleResult = settle({ outcome: "error", context: {} }, {
  model: activeModel,
  sessionManager: { getBranch: () => quotaBranch },
});
assert.deepEqual(settleResult, { continue: true }, "quota failure advances via settle continuation");
assert.equal(appended.length, 3, "advance and router state are durably recorded");
assert.equal(appended[2].data.state.step, 1);

for (const chainId of ["luna"]) {
  const chain = FALLBACK_CHAINS[chainId];
  const branch = [
    { type: "custom", customType: VIRTUAL_MODEL_STATE_ENTRY, data: { provider: "fallback", modelId: chainId, state: { step: 0, runId: `${chainId}-run` } } },
    { type: "message", message: { role: "assistant", provider: chain[0].provider, model: chain[0].model, stopReason: "error", errorMessage: "insufficient_quota" } },
  ];
  const result = settle({ outcome: "error", context: {} }, {
    model: { provider: "fallback", id: chainId },
    sessionManager: { getBranch: () => branch },
  });
  assert.deepEqual(result, { continue: true }, `${chainId} settle advances from the primary`);
  assert.equal(appended.at(-1).data.state.step, 1);
  assert.equal(settle({ outcome: "error", context: {} }, {
    model: { provider: "fallback", id: chainId },
    sessionManager: { getBranch: () => [...branch, ...appended] },
  }), undefined, `${chainId} settle advances only once from its primary`);
  const lastIndex = chain.length - 1;
  const finalBranch = [
    { type: "custom", customType: VIRTUAL_MODEL_STATE_ENTRY, data: { provider: "fallback", modelId: chainId, state: { step: lastIndex, runId: `${chainId}-run` } } },
    { type: "message", message: { role: "assistant", provider: chain[lastIndex].provider, model: chain[lastIndex].model, stopReason: "error", errorMessage: "insufficient_quota" } },
  ];
  assert.equal(settle({ outcome: "error", context: {} }, {
    model: { provider: "fallback", id: chainId },
    sessionManager: { getBranch: () => finalBranch },
  }), undefined, `${chainId} settle does not advance past the last step`);
}

const repeated = settle({ outcome: "error", context: {} }, {
  model: activeModel,
  sessionManager: { getBranch: () => [...quotaBranch, ...appended] },
});
assert.equal(repeated, undefined, "same chain step cannot advance twice in one run");
assert.equal(settle({ outcome: "aborted", context: {} }, { model: activeModel, sessionManager: { getBranch: () => quotaBranch } }), undefined);
for (const errorMessage of ["prompt context overflow", "tool execution failed"]) {
  const branch = [...quotaBranch.slice(0, -1), { type: "message", message: { role: "assistant", provider: FALLBACK_CHAINS.builder[0].provider, model: FALLBACK_CHAINS.builder[0].model, stopReason: "error", errorMessage } }];
  assert.equal(settle({ outcome: "error", context: {} }, { model: activeModel, sessionManager: { getBranch: () => branch } }), undefined);
}
const builderLast = FALLBACK_CHAINS.builder.length - 1;
const exhaustedBranch = [
  ...quotaBranch.slice(0, -2),
  { type: "custom", customType: VIRTUAL_MODEL_STATE_ENTRY, data: { provider: "fallback", modelId: "builder", state: { step: builderLast, runId: "u1" } } },
  { type: "message", message: { role: "assistant", provider: FALLBACK_CHAINS.builder[builderLast].provider, model: FALLBACK_CHAINS.builder[builderLast].model, stopReason: "error", errorMessage: "insufficient_quota" } },
];
assert.equal(settle({ outcome: "error", context: {} }, { model: activeModel, sessionManager: { getBranch: () => exhaustedBranch } }), undefined, "exhausted chain ends without looping");
assert.equal(settle({ outcome: "error", context: {} }, { model: { provider: "openai", id: "gpt-6-luna" }, sessionManager: { getBranch: () => quotaBranch } }), undefined);

// Deep fast is wired into the router, not just defined next to it: while the preference is on and
// the router provider is usable, the workhorse chains start on the fast model, and fallback
// advancement indexes the chain that actually served the request. Judgment chains stay untouched.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-fallback-deepfast-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
try {
  const fastId = DEEP_FAST_MODEL;
  models.set(`${DEEP_FAST_PROVIDER}/${fastId}`, {
    provider: DEEP_FAST_PROVIDER, id: fastId, reasoning: true,
    thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
  });
  const fastRegistry = (providers) => ({
    find(provider, id) { return models.get(`${provider}/${id}`); },
    hasConfiguredAuth(model) { return providers.has(model.provider); },
  });
  const everyone = new Set(["openai-codex", "openai", "refuseless", "anthropic"]);
  const lunaRequest = { ...baseRequest, model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", reason: "user" };
  const route = (chainId, request, providers = everyone) =>
    virtualModels.get(`fallback/${chainId}`).route({ ...request, model: { provider: "fallback", id: chainId } }, { modelRegistry: fastRegistry(providers) });
  // deepFastEnabled caches by mtime; bump it explicitly so back-to-back writes are never served stale.
  let settingsTick = Date.now() / 1000;
  const setDeepFast = (on) => {
    const file = path.join(agentDir, "settings.json");
    fs.writeFileSync(file, JSON.stringify(on ? { deepFastMode: true } : {}));
    settingsTick += 10;
    fs.utimesSync(file, settingsTick, settingsTick);
  };

  setDeepFast(false);
  assert.equal(route("luna", lunaRequest).model.provider, "openai-codex", "off keeps the configured primary");

  setDeepFast(true);
  const fastScout = route("luna", lunaRequest);
  assert.equal(fastScout.model.provider, "refuseless", "on routes the scout chain to the fast model");
  assert.equal(fastScout.thinkingLevel, "low", "scouts run at low effort");
  assert.equal(route("builder", lunaRequest).model.provider, "refuseless", "the builder chain is accelerated");
  assert.equal(route("heavy", lunaRequest).model.provider, "refuseless", "the heavy chain is accelerated");
  assert.equal(route("builder", lunaRequest).thinkingLevel, "high", "builders keep the effort requested");
  assert.equal(route("sol", lunaRequest).model.provider, "openai-codex", "the sol chain is never swapped");
  assert.equal(route("conductor", lunaRequest).model.provider, DEEP_FAST_PROVIDER, "the conductor chain is never swapped onto the router, only its credential-less router step is skipped");
  assert.equal(route("conductor", lunaRequest, new Set(["opengateway", "refuseless"])).model.provider, "opengateway", "a configured conductor primary keeps its own provider");

  // No router credential: the configured chain serves the request instead of failing it.
  assert.equal(route("luna", lunaRequest, new Set(["openai-codex", "openai", "anthropic"])).model.provider, "openai-codex", "an unusable router is skipped");

  // A fast-model failure advances to the configured primary: settle must index the deep-fast chain.
  const fastBranch = [
    { type: "message", message: { role: "user", id: "u1" } },
    { type: "custom", customType: VIRTUAL_MODEL_STATE_ENTRY, data: { provider: "fallback", modelId: "luna", state: { step: 0, runId: "u1" } } },
    { type: "message", message: { role: "assistant", provider: "refuseless", model: fastId, stopReason: "error", errorMessage: "insufficient_quota" } },
  ];
  const before = appended.length;
  const settleResult = settle(
    { outcome: "error", context: {} },
    { model: { provider: "fallback", id: "luna" }, modelRegistry: fastRegistry(everyone), sessionManager: { getBranch: () => fastBranch } },
  );
  assert.deepEqual(settleResult, { continue: true }, "a fast-model quota error continues on the next step");
  const advance = appended.slice(before).find((e) => e.customType === VIRTUAL_MODEL_STATE_ENTRY);
  assert.equal(advance.data.state.step, 1, "the advance indexes the deep-fast chain");
  const afterAdvance = route("luna", { ...lunaRequest, reason: "continuation", state: advance.data.state });
  assert.equal(afterAdvance.model.provider, "openai-codex", "the next step is the configured primary");
} finally {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  fs.rmSync(agentDir, { recursive: true, force: true });
}

console.log("model-fallback smoke: PASS");
