import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
const mod = await jiti.import(path.join(root, "extensions/persistent-reasoning.ts"));

const {
  default: register,
  applyPersistentReasoning,
  cancelBackgroundResponse,
  deadlineExceededMessage,
  isPersistentEligible,
  persistentEnabled,
  readPersistentReasoning,
  writePersistentReasoning,
  SETTINGS_KEY,
  MODEL_ID,
  DEADLINE,
} = mod;

// --- Eligibility ---------------------------------------------------------------------------
assert.equal(SETTINGS_KEY, "persistentReasoning");
assert.equal(MODEL_ID, "gpt-6.3-astra");
assert.equal(DEADLINE, "24h");
assert.equal(isPersistentEligible({ provider: "openai", id: "gpt-6.3-astra" }), true);
assert.equal(isPersistentEligible({ provider: "openai", id: "gpt-6.2-astra" }), false, "only Astra 6.3 supports the mode");
assert.equal(isPersistentEligible({ provider: "openai-codex", id: "gpt-6.3-astra" }), false, "the codex provider rejects the experimental block");
assert.equal(isPersistentEligible({ provider: "openai", id: "gpt-6.2-sol" }), false);
assert.equal(isPersistentEligible(undefined), false);

// --- Request rewrite -----------------------------------------------------------------------
const rewritten = applyPersistentReasoning({
  model: "gpt-6.3-astra",
  input: [],
  reasoning: { effort: "high", summary: "auto" },
  include: ["reasoning.encrypted_content"],
  store: false,
});
assert.equal(rewritten.model, "gpt-6.3-astra", "the model is untouched");
assert.equal(rewritten.background, true, "a background run is what makes the deadline usable");
assert.deepEqual(rewritten.reasoning.experimental, { persistent: { deadline: "24h" } });
assert.equal("effort" in rewritten.reasoning, false, "effort and persistent mode cannot share a request");
assert.equal(rewritten.reasoning.summary, "auto", "unrelated reasoning fields survive");
assert.deepEqual(rewritten.tools, [{ type: "clock" }], "the hosted clock tool is part of the contract");
assert.deepEqual(rewritten.include, ["reasoning.encrypted_content"]);
assert.equal(rewritten.store, false, "stateless replay is preserved");
assert.equal(rewritten.input.length, 0);

const merged = applyPersistentReasoning({
  tools: [{ type: "function", name: "read" }, { type: "clock" }],
  include: ["reasoning.encrypted_content"],
});
assert.equal(merged.tools.filter((tool) => tool.type === "clock").length, 1, "the clock tool is never duplicated");
assert.equal(merged.include.filter((value) => value === "reasoning.encrypted_content").length, 1, "the include is never duplicated");
assert.equal(merged.tools[0].name, "read", "declared tools survive");

// A configuration_update carrying effort would re-enable the fixed mode mid-run.
const withUpdate = applyPersistentReasoning({
  input: [
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
    { type: "configuration_update", reasoning: { effort: "medium" } },
  ],
});
const update = withUpdate.input[1];
assert.equal("effort" in update.reasoning, false, "mid-run effort is removed");
assert.deepEqual(update.reasoning.experimental, { persistent: { deadline: "24h" } }, "renewing reuses the same item");
assert.equal(withUpdate.input[0].role, "user", "other input items are untouched");

assert.equal(applyPersistentReasoning(undefined), undefined, "a non-object payload is returned as is");
assert.equal(applyPersistentReasoning("text"), "text");

// --- Deadline outcome ----------------------------------------------------------------------
const expired = deadlineExceededMessage("Response incomplete: reasoning_deadline_exceeded", DEADLINE);
assert.match(expired, /deadline de 24h/);
assert.match(expired, /próxima mensagem/);
assert.equal(deadlineExceededMessage("overloaded", DEADLINE), "overloaded", "unrelated errors are untouched");

// --- Preference persistence ----------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "persistent-reasoning-smoke-"));
try {
  const settingsFile = path.join(dir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ contextMode: "high", defaultProvider: "openai" }));

  assert.equal(readPersistentReasoning(settingsFile), false, "off by default");
  assert.equal(persistentEnabled(settingsFile), false);

  writePersistentReasoning(settingsFile, true);
  const saved = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.equal(saved[SETTINGS_KEY], true);
  assert.equal(saved.contextMode, "high", "unrelated settings survive the write");
  assert.equal(saved.defaultProvider, "openai");

  const mtime = fs.statSync(settingsFile).mtimeMs;
  assert.equal(persistentEnabled(settingsFile), true, "the cache reads the fresh value");
  assert.equal(persistentEnabled(settingsFile), true, "a hit returns the cached value");
  fs.writeFileSync(settingsFile, JSON.stringify({ [SETTINGS_KEY]: false }));
  fs.utimesSync(settingsFile, new Date(), new Date(mtime + 1000));
  assert.equal(persistentEnabled(settingsFile), false, "an edit invalidates the cache");

  writePersistentReasoning(settingsFile, false);
  assert.equal(readPersistentReasoning(settingsFile), false);

  assert.equal(readPersistentReasoning(path.join(dir, "missing.json")), false, "a missing file never enables the mode");
  fs.writeFileSync(settingsFile, "not json");
  assert.equal(readPersistentReasoning(settingsFile), false, "a malformed file never enables the mode");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- Cancellation --------------------------------------------------------------------------
const calls = [];
const base = { baseUrl: "https://api.openai.com/v1/", responseId: "resp_1", apiKey: "sk-test" };
const okFetch = async (url, init) => {
  calls.push({ url, init });
  return { ok: true };
};
assert.equal(await cancelBackgroundResponse(base, okFetch), true);
assert.equal(calls[0].url, "https://api.openai.com/v1/responses/resp_1/cancel", "the trailing slash does not double up");
assert.equal(calls[0].init.method, "POST");
assert.equal(calls[0].init.headers.authorization, "Bearer sk-test");

calls.length = 0;
await cancelBackgroundResponse({ ...base, apiKey: undefined, headers: { "x-session-id": "s1" } }, okFetch);
assert.equal("authorization" in calls[0].init.headers, false, "no bearer header without a key");
assert.equal(calls[0].init.headers["x-session-id"], "s1", "extra headers are forwarded");

assert.equal(await cancelBackgroundResponse(base, async () => ({ ok: false })), false, "a rejected cancel is reported");
assert.equal(await cancelBackgroundResponse(base, async () => { throw new Error("network"); }), false, "a failed cancel never throws");
assert.equal(
  await cancelBackgroundResponse(base, () => new Promise(() => {}), 10),
  false,
  "a hung cancel respects its own timeout",
);

// --- Runtime wiring ------------------------------------------------------------------------
const handlers = new Map();
const commands = new Map();
const statuses = [];
const notifications = [];
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "persistent-reasoning-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
try {
  const pi = {
    on(name, handler) { handlers.set(name, handler); },
    registerCommand(name, command) { commands.set(name, command); },
  };
  register(pi);
  const settingsPath = path.join(agentDir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ [SETTINGS_KEY]: true }));
  fs.utimesSync(settingsPath, new Date(), new Date(Date.now() + 5000));

  const astra = { provider: "openai", id: "gpt-6.3-astra", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
  const ctx = (model = astra) => ({
    model,
    ui: { setStatus: (key, text) => statuses.push([key, text]), notify: (...args) => notifications.push(args) },
    sessionManager: { getSessionId: () => "session-1" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-test", headers: {} }) },
  });

  assert.deepEqual(
    handlers.get("before_provider_request")({ payload: { model: "gpt-6.3-astra", reasoning: { effort: "max" } } }, ctx()),
    { model: "gpt-6.3-astra", reasoning: { experimental: { persistent: { deadline: "24h" } } }, background: true, tools: [{ type: "clock" }], include: ["reasoning.encrypted_content"] },
    "an eligible model is rewritten",
  );
  assert.equal(
    handlers.get("before_provider_request")({ payload: { reasoning: { effort: "max" } } }, ctx({ provider: "openai", id: "gpt-6.2-sol" })),
    undefined,
    "another model keeps its fixed effort",
  );

  statuses.length = 0;
  handlers.get("model_select")({ model: astra }, ctx());
  assert.deepEqual(statuses.at(-1), ["persistent-reasoning", "🧠24h"], "the status shows the mode on Astra");
  handlers.get("model_select")({ model: { provider: "openai", id: "gpt-6.2-sol" } }, ctx());
  assert.deepEqual(statuses.at(-1), ["persistent-reasoning", undefined], "another model clears it");

  // An aborted turn must cancel the still-running background response.
  handlers.get("provider_stream_event")({ data: { type: "response.created", response: { id: "resp_live" } } }, ctx());
  const cancelled = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { cancelled.push(url); return { ok: true }; };
  try {
    assert.equal(handlers.get("message_end")({ message: { role: "assistant", stopReason: "aborted" } }, ctx()), undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(cancelled, ["https://api.openai.com/v1/responses/resp_live/cancel"], "the background run is cancelled");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // A completed response needs no cancellation.
  handlers.get("provider_stream_event")({ data: { type: "response.created", response: { id: "resp_done" } } }, ctx());
  cancelled.length = 0;
  globalThis.fetch = async (url) => { cancelled.push(url); return { ok: true }; };
  try {
    handlers.get("message_end")({ message: { role: "assistant", stopReason: "stop" } }, ctx());
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(cancelled, [], "a finished response is not cancelled");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const replaced = handlers.get("message_end")({ message: { role: "assistant", stopReason: "error", errorMessage: "Response incomplete: reasoning_deadline_exceeded" } }, ctx());
  assert.match(replaced.message.errorMessage, /deadline de 24h/, "an expired turn explains itself");

  fs.writeFileSync(settingsPath, JSON.stringify({ [SETTINGS_KEY]: false }));
  fs.utimesSync(settingsPath, new Date(), new Date(Date.now() + 10000));
  assert.equal(handlers.get("before_provider_request")({ payload: { reasoning: { effort: "max" } } }, ctx()), undefined, "off leaves the payload alone");

  statuses.length = 0;
  await commands.get("persist").handler("on", ctx());
  assert.deepEqual(statuses.at(-1), ["persistent-reasoning", "🧠24h"]);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8"))[SETTINGS_KEY], true, "the command persists the preference");
  await commands.get("persist").handler("off", ctx());
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8"))[SETTINGS_KEY], false);
  await commands.get("persist").handler("bogus", ctx());
  assert.equal(notifications.at(-1)[0], "Uso: /persist on | off | status");
} finally {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  fs.rmSync(agentDir, { recursive: true, force: true });
}

console.log("persistent-reasoning.smoke.mjs OK");