import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnvironment, establishIsolation, networkGuardEnvironment, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import { assertGatewaySettingsUnchanged, createTestCertificate, markGatewaySettingsSnapshot, seedSyntheticSession, startSimulatorOrigin } from "./lib/gateway-harness.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const ptyDriverPath = path.join(repoRoot, "extensions/test/lib/pty-session.py");
const vaultExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts");
const codexFastPath = path.join(repoRoot, "extensions/codex-fast-mode.ts");
const persistentReasoningPath = path.join(repoRoot, "extensions/persistent-reasoning.ts");
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(resolvePiSdkRoot(import.meta.url), "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GATEWAY_REPLAY_FIELD, GATEWAY_REPLAY_ROUTE_FIELD, sameGatewayRouteIdentity, parseGatewayRouteIdentity } = await jiti.import(path.join(repoRoot, "extensions/gateway/controls.ts"));
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));

function assertNonRetryableGatewayMessage(message, label) {
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(message.errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${message.errorMessage}`);
  }
  assert.equal(isRetryableAssistantError(message), false, `${label}: PI classifier accepted retry: ${message.errorMessage}`);
  assert.equal(/billing/i.test(message.errorMessage), true, `${label}: missing billing marker: ${message.errorMessage}`);
  assert.match(message.errorMessage, /no automatic retry/i, `${label}: missing no automatic retry marker`);
}

const TOKEN_A = "synthetic-controls-device-token-a";
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const SECRETS = [TOKEN_A, "ana@example.invalid"];
function redact(value) {
  let output = String(value);
  for (const secret of SECRETS) output = output.split(secret).join("[redacted]");
  return output;
}
function assertNoSecrets(value, context) {
  for (const secret of SECRETS) assert.equal(value.includes(secret), false, `${context} contains a synthetic secret`);
}
function route(overrides) {
  return {
    context: 100000, max_output: 4096, input: ["text", "image"], efforts: ["low", "medium", "high"],
    fast: false, persistent: false, ...overrides,
  };
}
const routeControlsA = route({ route_id: "route-controls-a", provider: "openai", model: "gpt-6.3-astra", name: "Astra Controls", operation: "responses", fast: true, persistent: true });
const routeControlsB = route({ route_id: "route-controls-b", provider: "openai", model: "gpt-6.3-astra-b", name: "Astra Controls B", operation: "responses", fast: true, persistent: true });
const routePlainB = route({ route_id: "route-plain-b", provider: "openai", model: "gpt-6.3-astra-plain", name: "Astra Plain", operation: "responses", efforts: ["low", "medium"], fast: false, persistent: false });
const routes = [routeControlsA, routeControlsB, routePlainB];
const providers = [{ id: "openai", health: "healthy", operations: ["responses"] }];
const simulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_A, profile: IDENTITY_A, providers, routes, revision: "rev-controls-1" }] });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
const account = gatewayCredentialAccount(origin, IDENTITY_A);
const SESSIONS = ["controls-main", "controls-expiry", "controls-conc-a", "controls-conc-b", "controls-direct", "controls-tui"];
for (const session of SESSIONS) seedSyntheticSession(sandbox, session, "Synthetic seed message.");
{
  const service = {};
  for (const session of SESSIONS) service[gatewayProfileAccount(session)] = JSON.stringify({ origin, account });
  service[`credential:${account}`] = TOKEN_A;
  fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": service }), { mode: 0o600 });
}
fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({
  theme: "dark",
  retry: { enabled: true, maxRetries: 2, baseDelayMs: 15, maxAgentDelayMs: 2_000, provider: { maxRetries: 2, maxRetryDelayMs: 200 } },
  compaction: { enabled: true, reserveTokens: 16, keepRecentTokens: 1 },
}, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: "synthetic-direct-openai-key" } }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "models.json"), `${JSON.stringify({
  providers: {
    "direct-installed": {
      baseUrl: "https://direct.synthetic.invalid/v1",
      api: "openai-completions",
      apiKey: "synthetic-direct-installed-key",
      models: [{
        id: "direct-chat", name: "Direct Chat", reasoning: false, input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 4096,
      }],
    },
    openai: {
      baseUrl: `${origin}/v1`,
      apiKey: "synthetic-direct-openai-key",
      models: [{
        id: "gpt-6.3-astra", name: "Direct Astra", api: "openai-responses", reasoning: true,
        thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
        input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
      }],
    },
  },
}, null, 2)}\n`);
fs.writeFileSync(path.join(sandbox, "notes.txt"), "CONTROLS-TOOL-BODY-456\n");
const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);
const guard = networkGuardEnvironment(sandbox);

function piEnv(overrides = {}) {
  return {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    PI_GATEWAY_URL: origin,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultFile,
    PI_GATEWAY_TEST_INFERENCE_TIMEOUT_MS: "500",
    ...guard.env,
    ...overrides,
  };
}

const commonFlags = ["--offline", "--model", "openai/gpt-4o-mini", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates"];
const readToolFlags = [...commonFlags, "--tools", "read"];
const noToolsFlags = [...commonFlags, "--no-tools"];
const ID_CONTROLS_A = "openai/responses/route-controls-a";
const ID_CONTROLS_B = "openai/responses/route-controls-b";
const ID_PLAIN_B = "openai/responses/route-plain-b";
const encoder = new TextEncoder();
const transcripts = [];
const processes = [];

function runProcess(command, args, { env, input, timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => { if (!settled) child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { settled = true; clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => { settled = true; clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(input);
  });
}

function createRpcSession({ sessionId, env, flags = readToolFlags, label, extraExtensions = [] }) {
  const extensionArgs = ["--extension", vaultExtensionPath, ...extraExtensions.flatMap((entry) => ["--extension", entry])];
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...flags, ...extensionArgs, "--session-id", sessionId], {
    cwd: sandbox, env, stdio: ["pipe", "pipe", "pipe"],
  });
  processes.push(child);
  let stdoutText = "";
  let stderrText = "";
  let lineBuffer = "";
  const records = [];
  const pending = new Map();
  let sequence = 0;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutText += chunk;
    lineBuffer += chunk;
    let newline = lineBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = lineBuffer.slice(0, newline);
      lineBuffer = lineBuffer.slice(newline + 1);
      newline = lineBuffer.indexOf("\n");
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      records.push(record);
      if (record.type === "response" && record.id && pending.has(record.id)) {
        const entry = pending.get(record.id);
        clearTimeout(entry.timer);
        pending.delete(record.id);
        entry.resolve(record);
      }
    }
  });
  child.stderr.on("data", (chunk) => { stderrText += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  function request(payload, timeoutMs = 20_000) {
    const id = payload.id ?? `synthetic-controls-request-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label}: RPC ${payload.type} timed out. ${redact(stderrText.slice(-1200))}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }
  async function waitFor(predicate, { timeoutMs = 20_000, fromIndex = 0, label: waitLabel = "record" } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let index = fromIndex; index < records.length; index += 1) {
        if (predicate(records[index], index)) return { record: records[index], index };
      }
      if (Date.now() > deadline) throw new Error(`${label}: timed out waiting for ${waitLabel}. ${redact(stderrText.slice(-1200))}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  async function promptAndSettle(message, timeoutMs = 25_000) {
    const start = records.length;
    const response = await request({ type: "prompt", message }, timeoutMs);
    const settled = await waitFor((record) => record.type === "agent_settled", { timeoutMs, fromIndex: start, label });
    return { response, start, settledIndex: settled.index };
  }
  async function prompt(message, timeoutMs = 20_000) {
    const start = records.length;
    const response = await request({ type: "prompt", message }, timeoutMs);
    const emitted = records.slice(start).filter((record) => record.type === "extension_ui_request");
    return { response, notifications: emitted.filter((record) => record.method === "notify") };
  }
  async function refreshCatalog() {
    const result = await prompt("/gateway refresh");
    const notification = result.notifications.at(-1);
    assert.ok(notification && /Gateway catalog (refreshed|unchanged)/.test(notification.message), `${label}: refresh failed: ${redact(JSON.stringify(result.notifications))}`);
    return result;
  }
  async function availableModels() {
    const response = await request({ type: "get_available_models" });
    assert.equal(response.success, true, `${label}: get_available_models failed`);
    return response.data.models;
  }
  async function setModel(modelId, provider = "gateway") {
    const response = await request({ type: "set_model", provider, modelId });
    assert.equal(response.success, true, `${label}: set_model failed: ${redact(JSON.stringify(response))}`);
    return response;
  }
  async function setThinking(level) {
    const response = await request({ type: "set_thinking_level", level });
    assert.equal(response.success, true, `${label}: set_thinking_level failed: ${redact(JSON.stringify(response))}`);
    return response;
  }
  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3_000);
      await exited;
      clearTimeout(killTimer);
    }
    assertNoSecrets(stdoutText, `${label} RPC stdout`);
    assertNoSecrets(stderrText, `${label} RPC stderr`);
    transcripts.push({ label, stdout: stdoutText, stderr: stderrText });
    return { stdoutText, stderrText, records };
  }
  return { request, prompt, promptAndSettle, refreshCatalog, availableModels, setModel, setThinking, waitFor, close, records, child };
}

function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function responsesText(text, id = "resp_controls_pi", usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }) {
  return frames([
    ["", { type: "response.created", response: { id } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_pi", role: "assistant", content: [] } }],
    ["", { type: "response.output_text.delta", output_index: 0, delta: text }],
    ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_pi", role: "assistant", content: [{ type: "output_text", text }] } }],
    ["", { type: "response.completed", response: { id, status: "completed", output: [], usage } }],
  ]);
}
function responsesOutputSse(id, items, usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }) {
  const events = [["", { type: "response.created", response: { id } }]];
  items.forEach((item, index) => {
    events.push(["", { type: "response.output_item.added", output_index: index, item }]);
    if (item.type === "message") events.push(["", { type: "response.output_text.delta", output_index: index, delta: item.content?.[0]?.text ?? "" }]);
    if (item.type === "function_call") events.push(["", { type: "response.function_call_arguments.delta", output_index: index, delta: item.arguments ?? "" }]);
    events.push(["", { type: "response.output_item.done", output_index: index, item }]);
  });
  events.push(["", { type: "response.completed", response: { id, status: "completed", output: items, usage } }]);
  return frames(events);
}
function lastUserText(body, field) {
  if (!Array.isArray(body?.[field])) return "";
  for (let index = body[field].length - 1; index >= 0; index -= 1) {
    const item = body[field][index];
    if ((field === "input" || field === "messages") && item?.role === "user") {
      if (typeof item.content === "string") return item.content;
      if (Array.isArray(item.content)) return item.content.map((block) => block?.text ?? "").join(" ");
    }
  }
  return "";
}
function requestLastUserText(body) {
  return lastUserText(body, "input") || lastUserText(body, "messages");
}
function assistantEnds(rpc, fromIndex) {
  return rpc.records.slice(fromIndex)
    .filter((record) => record.type === "message_end" && record.message?.role === "assistant")
    .map((record) => record.message);
}
function messageText(message) {
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}
function assertPersistentBody(body, label) {
  assert.equal("fast" in body, false, `${label}: fast field present in persistent mode`);
  assert.equal(body.service_tier, undefined, `${label}: service_tier invented`);
  assert.equal(body.ultrafast, undefined, `${label}: ultrafast invented`);
  assert.equal(body.background, undefined, `${label}: background storage was forced`);
  assert.equal(body.reasoning?.effort, undefined, `${label}: fixed effort coexisted with persistent mode`);
  assert.deepEqual(body.reasoning?.experimental, { persistent: { deadline: "24h", clock: { type: "hosted" } } }, `${label}: persistent block mismatch`);
  const tools = Array.isArray(body.tools) ? body.tools : [];
  assert.equal(tools.filter((tool) => tool?.type === "clock").length, 1, `${label}: hosted clock tool not unique`);
  const include = Array.isArray(body.include) ? body.include : [];
  assert.equal(include.filter((entry) => entry === "reasoning.encrypted_content").length, 1, `${label}: encrypted reasoning include not unique`);
}
const persistentToolOutput = [
  { type: "reasoning", id: "rs_t1", encrypted_content: "enc-tool", summary: [{ type: "summary_text", text: "planning" }] },
  { type: "reasoning_deadline", id: "rd_t1", deadline: "2026-12-19T00:00:00Z" },
  { type: "message", id: "msg_t1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Reading notes." }] },
  { type: "current_time_reminder", id: "ctr_t1", text: "2026-12-18T23:00:00Z" },
  { type: "function_call", id: "fc_t1", call_id: "call_t1", name: "read", arguments: "{\"path\":\"notes.txt\"}" },
  { type: "clock_call", id: "clock_t1", call_id: "clock_call_t1", tool: "clock" },
  { type: "clock_call_output", id: "clo_t1", call_id: "clock_call_t1", output: "2026-12-18T23:00:01Z" },
];

let summaryMode = false;
let replyCounter = 0;
simulator.setInference((call) => {
  const text = requestLastUserText(call.body);
  if (summaryMode) {
    return sseResponse(responsesText("Compacted controls summary.", "resp_controls_summary"), { "x-request-id": "gw-controls-summary" });
  }
  if (text.includes("controls persist tool")) {
    const input = Array.isArray(call.body.input) ? call.body.input : [];
    if (input.some((item) => item?.type === "function_call_output")) {
      return sseResponse(responsesText("Tool done", "resp_controls_tool_2"), { "x-request-id": "gw-controls-tool-2" });
    }
    return sseResponse(responsesOutputSse("resp_controls_tool_1", persistentToolOutput), { "x-request-id": "gw-controls-tool-1" });
  }
  replyCounter += 1;
  return sseResponse(responsesText(`controls reply ${replyCounter}`, `resp_controls_${replyCounter}`), { "x-request-id": `gw-controls-${replyCounter}` });
});

console.log("gateway controls real PI: per-route Fast, Persistent and thinking bodies");
{
  const rpc = createRpcSession({ sessionId: "controls-main", env: piEnv(), flags: readToolFlags, label: "controls-rpc-main" });
  try {
    await rpc.refreshCatalog();
    const models = await rpc.availableModels();
    assert.equal(models.some((model) => model.provider === "gateway" && model.id === ID_CONTROLS_A), true);
    assert.equal(models.some((model) => model.provider === "gateway" && model.id === ID_CONTROLS_B), true);
    assert.equal(models.some((model) => model.provider === "gateway" && model.id === ID_PLAIN_B), true);
    await rpc.setModel(ID_CONTROLS_A);
    await rpc.setThinking("medium");

    const controlsList = await rpc.prompt("/gateway controls");
    assert.match(controlsList.notifications.at(-1).message, /fast=off/);
    assert.match(controlsList.notifications.at(-1).message, /persistent=off/);
    assert.match(controlsList.notifications.at(-1).message, /route fast=true/);
    assert.match(controlsList.notifications.at(-1).message, /route persistent=true/);

    let mark = simulator.inferenceRequests().length;
    const offTurn = await rpc.promptAndSettle("controls off request");
    const offEnd = assistantEnds(rpc, offTurn.start).at(-1);
    assert.equal(offEnd.stopReason, "stop");
    const offRequests = simulator.inferenceRequests().slice(mark);
    assert.equal(offRequests.length, 1);
    const offBody = offRequests[0].body;
    assert.equal(offBody.model, "gpt-6.3-astra");
    assert.equal(offBody.reasoning?.effort, "medium");
    assert.equal("fast" in offBody, false);
    assert.equal(offBody.reasoning?.experimental, undefined);
    assert.equal(JSON.stringify(offBody).includes("deadline"), false);
    assert.equal(JSON.stringify(offBody).includes("clock"), false);

    const fastOn = await rpc.prompt("/gateway fast on");
    assert.match(fastOn.notifications.at(-1).message, /Fast enabled/);
    mark = simulator.inferenceRequests().length;
    const fastTurn = await rpc.promptAndSettle("controls fast request");
    const fastEnd = assistantEnds(rpc, fastTurn.start).at(-1);
    assert.equal(fastEnd.stopReason, "stop");
    const fastBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(fastBody.fast, true);
    assert.equal(fastBody.service_tier, undefined);
    assert.equal(fastBody.ultrafast, undefined);
    assert.equal(fastBody.reasoning?.effort, undefined);
    const fastCost = fastEnd.usage.cost;
    assert.equal([fastCost.input, fastCost.output, fastCost.cacheRead, fastCost.cacheWrite, fastCost.total].every((value) => value === 0), true, "Fast invented a cost multiplier");

    const persistOn = await rpc.prompt("/gateway persist on");
    assert.match(persistOn.notifications.at(-1).message, /Persistent reasoning enabled/);
    mark = simulator.inferenceRequests().length;
    const persistTurn = await rpc.promptAndSettle("controls persist request");
    assert.equal(assistantEnds(rpc, persistTurn.start).at(-1).stopReason, "stop");
    const persistBody = simulator.inferenceRequests().slice(mark)[0].body;
    assertPersistentBody(persistBody, "persistent request");
    assert.equal(persistBody.tools.some((tool) => tool?.name === "read"), true);

    await rpc.setModel(ID_CONTROLS_B);
    await rpc.setThinking("medium");
    const controlsB = await rpc.prompt("/gateway controls");
    assert.match(controlsB.notifications.at(-1).message, /fast=off/);
    assert.match(controlsB.notifications.at(-1).message, /persistent=off/);
    mark = simulator.inferenceRequests().length;
    const bSwitch = await rpc.promptAndSettle("controls route b switch");
    assert.equal(assistantEnds(rpc, bSwitch.start).at(-1).stopReason, "stop");
    const bSwitchBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(bSwitchBody.model, "gpt-6.3-astra-b");
    assert.equal("fast" in bSwitchBody, false, "Fast opt-in carried across route/model change");
    assert.equal(bSwitchBody.reasoning?.experimental, undefined, "Persistent opt-in carried across route/model change");
    assert.equal(bSwitchBody.reasoning?.effort, "medium");
    assert.equal(JSON.stringify(bSwitchBody).includes("deadline"), false);
    assert.equal(JSON.stringify(bSwitchBody).includes("clock"), false);

    const fastOnB = await rpc.prompt("/gateway fast on");
    assert.match(fastOnB.notifications.at(-1).message, /Fast enabled/);
    mark = simulator.inferenceRequests().length;
    const bFast = await rpc.promptAndSettle("controls route b fast");
    assert.equal(assistantEnds(rpc, bFast.start).at(-1).stopReason, "stop");
    const bFastBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(bFastBody.model, "gpt-6.3-astra-b");
    assert.equal(bFastBody.fast, true);
    assert.equal(bFastBody.reasoning?.experimental, undefined);

    await rpc.setModel(ID_PLAIN_B);
    await rpc.setThinking("medium");
    const controlsPlain = await rpc.prompt("/gateway controls");
    assert.match(controlsPlain.notifications.at(-1).message, /fast=off/);
    assert.match(controlsPlain.notifications.at(-1).message, /persistent=off/);
    const fastRefusedPlain = await rpc.prompt("/gateway fast on");
    assert.match(fastRefusedPlain.notifications.at(-1).message, /not confirmed/);
    const persistRefusedPlain = await rpc.prompt("/gateway persist on");
    assert.match(persistRefusedPlain.notifications.at(-1).message, /not confirmed/);
    const statePlain = await rpc.prompt("/gateway controls");
    assert.match(statePlain.notifications.at(-1).message, /fast=off/);
    assert.match(statePlain.notifications.at(-1).message, /persistent=off/);
    mark = simulator.inferenceRequests().length;
    const plainTurn = await rpc.promptAndSettle("controls plain route request");
    assert.equal(assistantEnds(rpc, plainTurn.start).at(-1).stopReason, "stop");
    const plainBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(plainBody.model, "gpt-6.3-astra-plain");
    assert.equal("fast" in plainBody, false, "refused Fast control still changed the request");
    assert.equal(plainBody.reasoning?.experimental, undefined, "refused Persistent control still changed the request");
    assert.equal(plainBody.reasoning?.effort, "medium");

    await rpc.setModel(ID_CONTROLS_A);
    await rpc.setThinking("medium");
    const controlsReturn = await rpc.prompt("/gateway controls");
    assert.match(controlsReturn.notifications.at(-1).message, /fast=off/);
    assert.match(controlsReturn.notifications.at(-1).message, /persistent=off/);
    mark = simulator.inferenceRequests().length;
    const returnTurn = await rpc.promptAndSettle("controls return to route a");
    assert.equal(assistantEnds(rpc, returnTurn.start).at(-1).stopReason, "stop");
    const returnBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(returnBody.model, "gpt-6.3-astra");
    assert.equal("fast" in returnBody, false, "returning to route A reactivated Fast");
    assert.equal(returnBody.reasoning?.experimental, undefined, "returning to route A reactivated Persistent");
    assert.equal(returnBody.reasoning?.effort, "medium");

    const persistOnA = await rpc.prompt("/gateway persist on");
    assert.match(persistOnA.notifications.at(-1).message, /Persistent reasoning enabled/);
    await rpc.setThinking("high");
    mark = simulator.inferenceRequests().length;
    const persistThinking = await rpc.promptAndSettle("controls persist thinking changed");
    assert.equal(assistantEnds(rpc, persistThinking.start).at(-1).stopReason, "stop");
    const persistThinkingBody = simulator.inferenceRequests().slice(mark)[0].body;
    assertPersistentBody(persistThinkingBody, "persistent thinking change");
    const persistThinkingInput = JSON.stringify(persistThinkingBody.input);
    assert.equal(persistThinkingInput.includes("configuration_update"), false, "ordinary effort change injected a configuration update");
    assert.equal(persistThinkingInput.includes("deadline"), false, "ordinary effort change injected a deadline update");

    const persistOff = await rpc.prompt("/gateway persist off");
    assert.match(persistOff.notifications.at(-1).message, /Persistent disabled/);
    await rpc.setThinking("high");
    mark = simulator.inferenceRequests().length;
    const effortTurn = await rpc.promptAndSettle("controls effort changed");
    assert.equal(assistantEnds(rpc, effortTurn.start).at(-1).stopReason, "stop");
    const effortBody = simulator.inferenceRequests().slice(mark)[0].body;
    assert.equal(effortBody.reasoning?.effort, "high");
    assert.equal(JSON.stringify(effortBody).includes("deadline"), false);
    assert.equal(JSON.stringify(effortBody).includes("experimental"), false);
    assert.equal(JSON.stringify(effortBody.input).includes("configuration_update"), false);
    console.log("  per-route Fast, Persistent and thinking bodies ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
  try {
    const persistToolOn = await rpc.prompt("/gateway persist on");
    assert.match(persistToolOn.notifications.at(-1).message, /Persistent reasoning enabled/);
    const mark = simulator.inferenceRequests().length;
    const toolTurn = await rpc.promptAndSettle("controls persist tool", 30_000);
    const toolEnds = assistantEnds(rpc, toolTurn.start);
    assert.equal(toolEnds.length, 2, "persistent tool continuation did not produce two assistant messages");
    assert.equal(toolEnds[0].stopReason, "toolUse");
    assert.equal(toolEnds[1].stopReason, "stop");
    assert.equal(messageText(toolEnds[1]), "Tool done");
    const toolRequests = simulator.inferenceRequests().slice(mark);
    assert.equal(toolRequests.length, 2, "persistent tool roundtrip sent an unexpected number of requests");
    assertPersistentBody(toolRequests[0].body, "persistent tool first request");
    const continuationBody = toolRequests[1].body;
    assertPersistentBody(continuationBody, "persistent tool continuation request");
    const inputItems = continuationBody.input;
    const indexOfId = (id) => inputItems.findIndex((item) => item?.id === id);
    const orderedIds = ["rs_t1", "rd_t1", "msg_t1", "ctr_t1", "fc_t1", "clock_t1", "clo_t1"];
    const positions = orderedIds.map(indexOfId);
    assert.equal(positions.every((position) => position >= 0), true, `missing preserved items: ${JSON.stringify(positions)}`);
    for (let index = 1; index < positions.length; index += 1) {
      assert.equal(positions[index - 1] < positions[index], true, `preserved item order changed: ${JSON.stringify(positions)}`);
    }
    assert.equal(inputItems[positions[0]].encrypted_content, "enc-tool", "encrypted reasoning was lost in real PI history");
    assert.equal(inputItems[positions[2]].phase, "commentary", "message phase was lost in real PI history");
    const outputIndex = inputItems.findIndex((item) => item?.type === "function_call_output" && item?.call_id === "call_t1");
    assert.equal(outputIndex > positions[6], true, "tool result did not follow the preserved output");
    const deadlineItems = inputItems.filter((item) => item?.type === "reasoning_deadline");
    assert.equal(deadlineItems.length, 1, "deadline item duplicated or missing after tool continuation");
    assert.equal(deadlineItems[0].id, "rd_t1");
    assert.equal(deadlineItems[0].deadline, "2026-12-19T00:00:00Z", "tool continuation changed the original deadline");
    assert.equal(inputItems.filter((item) => item?.type === "clock_call").length, 1);
    assert.equal(inputItems.filter((item) => item?.type === "clock_call_output").length, 1);
    const storedReplay = toolEnds[0][GATEWAY_REPLAY_FIELD];
    assert.equal(Array.isArray(storedReplay), true, "assistant message did not retain replay items in session history");
    assert.deepEqual(storedReplay.map((record) => record.item.type), ["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);
    const storedRoute = parseGatewayRouteIdentity(toolEnds[0][GATEWAY_REPLAY_ROUTE_FIELD]);
    assert.equal(storedRoute?.routeId, "route-controls-a", "replay items were not bound to the originating route");
    assert.equal(storedRoute?.model, "gpt-6.3-astra");

    await rpc.setModel(ID_CONTROLS_B);
    await rpc.setThinking("medium");
    const crossControls = await rpc.prompt("/gateway controls");
    assert.match(crossControls.notifications.at(-1).message, /fast=off/);
    assert.match(crossControls.notifications.at(-1).message, /persistent=off/);
    const persistOnB = await rpc.prompt("/gateway persist on");
    assert.match(persistOnB.notifications.at(-1).message, /Persistent reasoning enabled/);
    const markCross = simulator.inferenceRequests().length;
    const crossTurn = await rpc.promptAndSettle("controls route b replay prompt");
    assert.equal(assistantEnds(rpc, crossTurn.start).at(-1).stopReason, "stop");
    const crossBody = simulator.inferenceRequests().slice(markCross)[0].body;
    assertPersistentBody(crossBody, "route B persistent replay request");
    assert.equal(crossBody.model, "gpt-6.3-astra-b");
    const crossInput = JSON.stringify(crossBody.input);
    for (const id of ["rd_t1", "ctr_t1", "clock_t1", "clo_t1"]) {
      assert.equal(crossInput.includes(id), false, `route A temporal item ${id} leaked into route B replay`);
    }
    assert.equal(crossInput.includes("reasoning_deadline"), false, "route A deadline item leaked into route B replay");
    assert.equal(crossInput.includes("clock_call"), false, "route A clock item leaked into route B replay");

    await rpc.setModel(ID_CONTROLS_A);
    await rpc.setThinking("high");
    const persistOnA = await rpc.prompt("/gateway persist on");
    assert.match(persistOnA.notifications.at(-1).message, /Persistent reasoning enabled/);
    console.log("  persistent tool continuation retains required items ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
  try {
    summaryMode = true;
    const compactStart = rpc.records.length;
    const markCompact = simulator.inferenceRequests().length;
    const compactResponse = await rpc.request({ type: "compact" }, 30_000);
    assert.equal(compactResponse.success, true, `compaction request failed: ${redact(JSON.stringify(compactResponse))}`);
    await rpc.waitFor((record) => record.type === "compaction_end", { fromIndex: compactStart, timeoutMs: 30_000, label: "controls compaction" });
    summaryMode = false;
    const compactRequests = simulator.inferenceRequests().slice(markCompact);
    assert.equal(compactRequests.length >= 1, true, "compaction did not use the Gateway model");
    for (const request of compactRequests) {
      assertPersistentBody(request.body, "compaction request");
      const serializedInput = JSON.stringify(request.body.input);
      assert.equal(serializedInput.includes("configuration_update"), false, "compaction injected an effort update");
      assert.equal(serializedInput.includes("experimental"), false, "compaction put a persistent block into the input items");
    }
    const state = await rpc.request({ type: "get_state" });
    assert.equal(typeof state.data.sessionFile === "string" && fs.existsSync(state.data.sessionFile), true, "session file unavailable after compaction");
    const sessionText = fs.readFileSync(state.data.sessionFile, "utf8");
    assert.equal(sessionText.includes(GATEWAY_REPLAY_FIELD), true, "session history lost preserved replay items");
    assert.equal(sessionText.includes("clock_call_output"), true, "session history lost the clock output item");
    assert.equal(sessionText.includes("enc-tool"), true, "session history lost encrypted reasoning");
    assertNoSecrets(sessionText, "controls PI session file");
    const markAfter = simulator.inferenceRequests().length;
    const afterCompact = await rpc.promptAndSettle("after compact controls");
    assert.equal(assistantEnds(rpc, afterCompact.start).at(-1).stopReason, "stop");
    const afterBody = simulator.inferenceRequests().slice(markAfter)[0].body;
    assertPersistentBody(afterBody, "post-compaction request");
    assert.equal(JSON.stringify(afterBody.input).includes("Compacted controls summary."), true, "compaction summary was not carried forward");
    assert.equal(JSON.stringify(afterBody.input).includes("alpha-missing"), false);
    console.log("  persistent compaction preserves session items and carries the summary ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
  try {
    simulator.setCatalog(TOKEN_A, {
      revision: "rev-controls-cap-removed",
      routes: routes.map((entry) => entry.route_id === "route-controls-a" ? { ...entry, fast: false, persistent: false } : { ...entry }),
    });
    await rpc.refreshCatalog();
    const markDenied = simulator.inferenceRequests().length;
    const deniedStart = rpc.records.length;
    const deniedTurn = await rpc.promptAndSettle("controls capability removed");
    assert.equal(simulator.inferenceRequests().length - markDenied, 0, "route without persistent capability reached the origin");
    const deniedSlice = rpc.records.slice(deniedTurn.start);
    assert.equal(deniedSlice.filter((record) => record.type === "auto_retry_start").length, 0);
    const deniedMessage = assistantEnds(rpc, deniedStart).at(-1);
    assert.equal(deniedMessage.stopReason, "error");
    assert.deepEqual(deniedMessage.content, []);
    assert.match(deniedMessage.errorMessage, /denied locally/);
    assert.match(deniedMessage.errorMessage, /persistent_unsupported/);
    assert.match(deniedMessage.errorMessage, /not confirmed/);
    assert.match(deniedMessage.errorMessage, /No request was sent/);
    assertNonRetryableGatewayMessage(deniedMessage, "route without persistent capability");
    const deniedDiagnostic = (deniedMessage.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(deniedDiagnostic.phase, "local");
    assert.equal(deniedDiagnostic.code, "persistent_unsupported");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(simulator.inferenceRequests().length - markDenied, 0, "denied control retried after the backoff window");

    simulator.setCatalog(TOKEN_A, {
      revision: "rev-controls-cap-restored",
      routes: routes.map((entry) => ({ ...entry })),
    });
    await rpc.refreshCatalog();
    simulator.setCatalog(TOKEN_A, {
      revision: "rev-controls-route-removed",
      routes: routes.filter((entry) => entry.route_id !== "route-controls-a").map((entry) => ({ ...entry })),
    });
    await rpc.refreshCatalog();
    const modelsAfterRemoval = await rpc.availableModels();
    assert.equal(modelsAfterRemoval.some((model) => model.provider === "gateway" && model.id === ID_CONTROLS_A), false, "removed route stayed in the selector");
    simulator.setCatalog(TOKEN_A, {
      revision: "rev-controls-route-returned",
      routes: routes.map((entry) => ({ ...entry })),
    });
    await rpc.refreshCatalog();
    await rpc.setModel(ID_CONTROLS_A);
    await rpc.setThinking("medium");
    const controlsReturned = await rpc.prompt("/gateway controls");
    assert.match(controlsReturned.notifications.at(-1).message, /fast=off/);
    assert.match(controlsReturned.notifications.at(-1).message, /persistent=off/);
    const markReturned = simulator.inferenceRequests().length;
    const returnedTurn = await rpc.promptAndSettle("controls after catalog return");
    assert.equal(assistantEnds(rpc, returnedTurn.start).at(-1).stopReason, "stop");
    const returnedBody = simulator.inferenceRequests().slice(markReturned)[0].body;
    assert.equal(returnedBody.model, "gpt-6.3-astra");
    assert.equal("fast" in returnedBody, false, "removed route opt-in reactivated after return");
    assert.equal(returnedBody.reasoning?.experimental, undefined, "removed route opt-in reactivated after return");
    assert.equal(returnedBody.reasoning?.effort, "medium");
    await rpc.close();
    console.log("  capability revision and route removal clear route controls ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway controls real PI: persistent expiry ends incomplete without renewal");
{
  simulator.setInference(() => sseResponse(frames([
    ["", { type: "response.created", response: { id: "resp_controls_expired" } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_expired", role: "assistant", content: [] } }],
    ["", { type: "response.output_text.delta", output_index: 0, delta: "partial before expiry" }],
    ["", { type: "response.incomplete", response: { id: "resp_controls_expired", status: "incomplete", output: [], usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 }, incomplete_details: { reason: "reasoning_deadline_exceeded" } } }],
  ]), { "x-request-id": "gw-controls-expired" }));
  const rpc = createRpcSession({ sessionId: "controls-expiry", env: piEnv(), flags: readToolFlags, label: "controls-rpc-expiry" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_CONTROLS_A);
    await rpc.setThinking("high");
    const persistOn = await rpc.prompt("/gateway persist on");
    assert.match(persistOn.notifications.at(-1).message, /Persistent reasoning enabled/);
    const markInference = simulator.inferenceRequests().length;
    const markRequests = simulator.requests().length;
    const start = rpc.records.length;
    const promptResponse = await rpc.request({ type: "prompt", message: "persist expiry prompt" });
    assert.equal(promptResponse.success, true);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 25_000, label: "persistent expiry settle" });
    const slice = rpc.records.slice(start);
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "expiry triggered PI auto-retry");
    const ends = assistantEnds(rpc, start);
    assert.equal(ends.length, 1);
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.deepEqual(message.content, [], "expiry left fabricated content");
    assert.match(message.errorMessage, /persistent reasoning deadline expired/);
    assert.match(message.errorMessage, /reasoning_deadline_exceeded/);
    assert.match(message.errorMessage, /incomplete/);
    assertNonRetryableGatewayMessage(message, "persistent expiry");
    const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(diagnostic.phase, "incomplete");
    assert.equal(diagnostic.code, "reasoning_deadline_exceeded");
    assert.equal(diagnostic.recovery.retryable, false);
    assert.equal(diagnostic.recovery.automatic, false);
    assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
    const expiredRequests = simulator.inferenceRequests().slice(markInference);
    assert.equal(expiredRequests.length, 1, "expiry launched a new generation");
    assertPersistentBody(expiredRequests[0].body, "expiry request");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(simulator.inferenceRequests().length - markInference, 1, "expiry retried after the backoff window");
    const laterPaths = simulator.requests().slice(markRequests).map((entry) => entry.path);
    assert.equal(laterPaths.some((entry) => entry.includes("cancel")), false, "expiry triggered a cancellation operation");
    await rpc.close();
    console.log("  persistent expiry ends incomplete without renewal ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway controls real PI: partial response and another session never cancel an unrelated request");
{
  const gate = createGate();
  simulator.setInference((call) => {
    const text = requestLastUserText(call.body);
    if (text.includes("concurrent long")) {
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(frames([
            ["", { type: "response.created", response: { id: "resp_conc_a" } }],
            ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_conc_a", role: "assistant", content: [] } }],
            ["", { type: "response.output_text.delta", output_index: 0, delta: "A-part" }],
          ])));
          await gate.promise;
          controller.enqueue(encoder.encode(frames([
            ["", { type: "response.output_text.delta", output_index: 0, delta: "A-done" }],
            ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_conc_a", role: "assistant", content: [{ type: "output_text", text: "A-partA-done" }] } }],
            ["", { type: "response.completed", response: { id: "resp_conc_a", status: "completed", output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } }],
          ])));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-conc-a" } });
    }
    if (text.includes("concurrent partial")) {
      return sseResponse(frames([
        ["", { type: "response.created", response: { id: "resp_conc_b" } }],
        ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_conc_b", role: "assistant", content: [] } }],
        ["", { type: "response.output_text.delta", output_index: 0, delta: "B-part" }],
      ]), { "x-request-id": "gw-conc-b" });
    }
    return sseResponse(responsesText("concurrent other", "resp_conc_other"));
  });
  const rpcA = createRpcSession({ sessionId: "controls-conc-a", env: piEnv(), flags: readToolFlags, label: "controls-rpc-conc-a" });
  const rpcB = createRpcSession({ sessionId: "controls-conc-b", env: piEnv(), flags: readToolFlags, label: "controls-rpc-conc-b" });
  try {
    await rpcA.refreshCatalog();
    await rpcA.setModel(ID_CONTROLS_A);
    await rpcA.setThinking("medium");
    await rpcB.refreshCatalog();
    await rpcB.setModel(ID_CONTROLS_A);
    await rpcB.setThinking("medium");
    const markRequests = simulator.requests().length;
    const markInference = simulator.inferenceRequests().length;
    const startA = rpcA.records.length;
    const promptA = await rpcA.request({ type: "prompt", message: "concurrent long request" });
    assert.equal(promptA.success, true);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !simulator.inferenceRequests().slice(markInference).some((call) => requestLastUserText(call.body).includes("concurrent long"))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(simulator.inferenceRequests().slice(markInference).some((call) => requestLastUserText(call.body).includes("concurrent long")), true, "session A request did not start");
    const startB = rpcB.records.length;
    const promptB = await rpcB.request({ type: "prompt", message: "concurrent partial request" });
    assert.equal(promptB.success, true);
    await rpcB.waitFor((record) => record.type === "agent_settled", { fromIndex: startB, timeoutMs: 25_000, label: "concurrent partial session B" });
    const bMessage = assistantEnds(rpcB, startB).at(-1);
    assert.equal(bMessage.stopReason, "error");
    assert.match(bMessage.errorMessage, /incomplete_response/);
    assertNonRetryableGatewayMessage(bMessage, "partial response session B");
    assert.equal(rpcB.records.slice(startB).filter((record) => record.type === "auto_retry_start").length, 0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(rpcA.records.slice(startA).some((record) => record.type === "agent_settled"), false, "session B settled session A");
    gate.release();
    await rpcA.waitFor((record) => record.type === "agent_settled", { fromIndex: startA, timeoutMs: 25_000, label: "concurrent long session A" });
    const aMessage = assistantEnds(rpcA, startA).at(-1);
    assert.equal(aMessage.stopReason, "stop", "session A was cancelled by session B");
    assert.equal(messageText(aMessage), "A-partA-done");
    assert.equal(simulator.inferenceRequests().length - markInference, 2, "concurrent sessions sent unexpected inference requests");
    const laterPaths = simulator.requests().slice(markRequests).map((entry) => entry.path);
    assert.equal(laterPaths.some((entry) => entry.includes("cancel")), false, "another session triggered a cancellation operation");
    await rpcA.close();
    await rpcB.close();
    console.log("  partial response and session isolation in real PI ok");
  } catch (error) {
    gate.release();
    await rpcA.close().catch(() => undefined);
    await rpcB.close().catch(() => undefined);
    throw error;
  }
}

function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

console.log("gateway controls real PI: direct identity outside the Gateway preserves allowed behavior");
{
  originServer.setIntercept((record) => {
    if (record.method === "POST" && record.url === "/v1/responses") {
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: responsesText("direct reply", "resp_direct") };
    }
    return undefined;
  });
  const rpc = createRpcSession({
    sessionId: "controls-direct",
    env: piEnv(),
    flags: noToolsFlags,
    label: "controls-rpc-direct",
    extraExtensions: [codexFastPath, persistentReasoningPath],
  });
  try {
    const models = await rpc.availableModels();
    assert.equal(models.some((model) => model.provider === "openai" && model.id === "gpt-6.3-astra"), true, "direct openai model unavailable");
    await rpc.setModel("gpt-6.3-astra", "openai");
    await rpc.setThinking("medium");

    const fastOn = await rpc.prompt("/fast on");
    assert.match(fastOn.notifications.at(-1).message, /Fast Mode ativado/);
    let mark = originServer.requests.length;
    const fastTurn = await rpc.promptAndSettle("direct fast prompt");
    const fastMessage = assistantEnds(rpc, fastTurn.start).at(-1);
    assert.equal(fastMessage.stopReason, "stop");
    assert.equal(messageText(fastMessage), "direct reply");
    const fastRecord = originServer.requests.slice(mark).find((record) => record.url === "/v1/responses");
    assert.ok(fastRecord, "direct openai request did not reach /v1/responses");
    const fastBody = JSON.parse(fastRecord.body);
    assert.equal(fastBody.service_tier, "priority", "direct Fast mode lost its service tier");
    assert.equal("fast" in fastBody, false, "gateway Fast field leaked into the direct provider");
    assert.equal(fastBody.reasoning?.experimental, undefined, "gateway Persistent block leaked into the direct provider");
    assert.equal(fastBody.background, undefined);

    const fastOff = await rpc.prompt("/fast off");
    assert.match(fastOff.notifications.at(-1).message, /Fast Mode desativado/);
    const persistOn = await rpc.prompt("/persist on");
    assert.match(persistOn.notifications.at(-1).message, /Persistent reasoning ativado/);
    mark = originServer.requests.length;
    const persistTurn = await rpc.promptAndSettle("direct persist prompt");
    const persistMessage = assistantEnds(rpc, persistTurn.start).at(-1);
    assert.equal(persistMessage.stopReason, "stop");
    assert.equal(messageText(persistMessage), "direct reply");
    const persistRecord = originServer.requests.slice(mark).find((record) => record.url === "/v1/responses");
    assert.ok(persistRecord, "direct persistent request did not reach /v1/responses");
    const persistBody = JSON.parse(persistRecord.body);
    assert.equal(persistBody.background, true, "direct Persistent behavior lost background");
    assert.equal(persistBody.reasoning?.experimental?.persistent?.deadline, "24h");
    assert.equal(persistBody.reasoning?.effort, undefined);
    assert.equal(Array.isArray(persistBody.tools) && persistBody.tools.some((tool) => tool?.type === "clock"), true);
    assert.equal(Array.isArray(persistBody.include) && persistBody.include.includes("reasoning.encrypted_content"), true);
    await rpc.close();
    console.log("  direct identity outside the Gateway preserves allowed behavior ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    originServer.clearIntercept();
    const original = settingsSnapshot.get("settings.json");
    if (original !== undefined) fs.writeFileSync(path.join(agentDir, "settings.json"), original);
  }
}

function startupSteps(extra = []) {
  return [
    { waitFor: "Press ctrl+o to show full startup help", timeoutMs: 25_000 },
    { sleepMs: 200 },
    ...extra,
    { send: "\u0004" },
  ];
}

async function runTui({ sessionId, env, steps, label, flags = readToolFlags }) {
  const transcriptPath = path.join(sandbox, `controls-tui-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...flags, "--extension", vaultExtensionPath, "--session-id", sessionId],
    cwd: sandbox,
    env,
    transcript: transcriptPath,
    steps,
    exitTimeoutMs: 8_000,
  };
  const driver = await runProcess("python3", [ptyDriverPath], {
    env: cleanEnvironment(sandbox),
    input: JSON.stringify(config),
    timeoutMs: 80_000,
  });
  const transcript = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
  transcripts.push({ label, transcript });
  let result;
  try { result = JSON.parse(driver.stdout.trim()); } catch { result = { ok: false, exitCode: driver.code, error: `invalid driver output: ${redact(driver.stdout.slice(-500))}` }; }
  if (!result.ok || result.exitCode !== 0) {
    throw new Error(`${label} TUI failed: ${result.error ?? `exit ${result.exitCode}`}\n${redact(transcript.slice(-2500))}`);
  }
  assertNoSecrets(transcript, `${label} TUI transcript`);
  return { transcript, result };
}

console.log("gateway controls real PI: TUI renders control state and refusals");
{
  simulator.setInference((call) => {
    const text = requestLastUserText(call.body);
    if (text.includes("tui fast prompt")) return sseResponse(responsesText("TUI fast ok", "resp_tui_fast"), { "x-request-id": "gw-tui-fast" });
    if (text.includes("tui persist prompt")) return sseResponse(responsesText("TUI persist ok", "resp_tui_persist"), { "x-request-id": "gw-tui-persist" });
    if (text.includes("tui plain prompt")) return sseResponse(responsesText("TUI plain ok", "resp_tui_plain"), { "x-request-id": "gw-tui-plain" });
    return sseResponse(responsesText("TUI other ok", "resp_tui_other"));
  });
  const mark = simulator.inferenceRequests().length;
  const tui = await runTui({
    sessionId: "controls-tui",
    env: piEnv(),
    label: "controls-tui-render",
    steps: startupSteps([
      { send: "/gateway status\r" },
      { waitFor: "Connected to ", timeoutMs: 15_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 12_000 },
      { send: "/model gateway/openai/responses/route-controls-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/gateway fast on\r" },
      { waitFor: "Fast enabled", timeoutMs: 8_000 },
      { send: "tui fast prompt\r" },
      { waitFor: "TUI fast ok", timeoutMs: 20_000 },
      { sleepMs: 300 },
      { send: "/gateway persist on\r" },
      { waitFor: "Persistent reasoning enabled", timeoutMs: 8_000 },
      { send: "tui persist prompt\r" },
      { waitFor: "TUI persist ok", timeoutMs: 20_000 },
      { sleepMs: 300 },
      { send: "/gateway persist off\r" },
      { waitFor: "Persistent disabled", timeoutMs: 8_000 },
      { send: "/model gateway/openai/responses/route-plain-b\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/gateway fast on\r" },
      { waitFor: "not confirmed", timeoutMs: 8_000 },
      { send: "tui plain prompt\r" },
      { waitFor: "TUI plain ok", timeoutMs: 20_000 },
      { sleepMs: 300 },
    ]),
  });
  const flat = tui.transcript
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\s+/g, " ");
  assert.equal(flat.includes(ID_CONTROLS_A), true, "TUI did not select the controls route");
  assert.equal(flat.includes("Fast enabled"), true, "TUI did not render the Fast state");
  assert.equal(flat.includes("Persistent reasoning enabled"), true, "TUI did not render the Persistent state");
  assert.equal(flat.includes("not confirmed"), true, "TUI did not render the route capability refusal");
  assert.equal(flat.includes("TUI fast ok"), true);
  assert.equal(flat.includes("TUI persist ok"), true);
  assert.equal(flat.includes("TUI plain ok"), true);
  const tuiRequests = simulator.inferenceRequests().slice(mark);
  const fastRequest = tuiRequests.find((call) => requestLastUserText(call.body).includes("tui fast prompt"));
  const persistRequest = tuiRequests.find((call) => requestLastUserText(call.body).includes("tui persist prompt"));
  const plainRequest = tuiRequests.find((call) => requestLastUserText(call.body).includes("tui plain prompt"));
  assert.ok(fastRequest && persistRequest && plainRequest, "TUI prompts did not reach the inference origin");
  assert.equal(fastRequest.body.fast, true);
  assert.equal(fastRequest.body.reasoning?.effort, undefined);
  assertPersistentBody(persistRequest.body, "TUI persistent request");
  assert.equal("fast" in plainRequest.body, false, "refused Fast control changed the TUI request");
  assert.equal(plainRequest.body.reasoning?.experimental, undefined, "refused Persistent control changed the TUI request");
  console.log("  TUI control state and refusals ok");
}

guard.assertNoViolations();
for (const process of processes) {
  if (process.exitCode === null) process.kill("SIGKILL");
}
await originServer.close();
assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
console.log("gateway controls TUI/RPC smoke: PASS");
