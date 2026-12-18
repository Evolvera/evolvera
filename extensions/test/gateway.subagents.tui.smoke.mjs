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
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const piCliPath = path.join(sdkRoot, "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));

const TOKEN_A = "synthetic-subagents-device-token-a";
const TOKEN_B = "synthetic-subagents-device-token-b";
const TOKEN_C = "synthetic-subagents-device-token-c";
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const IDENTITY_B = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };
const IDENTITY_C = { issuer: "synthetic-issuer", identity: "carla@example.invalid", organization: "org-c", device: "device-c" };
const SECRETS = [TOKEN_A, TOKEN_B, TOKEN_C, "ana@example.invalid", "bruno@example.invalid", "carla@example.invalid"];
const LOCAL_DIRECT_KEY = "synthetic-direct-openai-key";
const LOCAL_REFUSELESS_KEY = "synthetic-direct-refuseless-key";
const encoder = new TextEncoder();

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
const ROUTE_A = route({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" });
const ROUTE_B = route({ route_id: "route-resp-b", provider: "openai", model: "gpt-6.3-astra-b", name: "GPT Astra B", operation: "responses" });
const ROUTES = [ROUTE_A, ROUTE_B];
const PROVIDERS = [{ id: "openai", health: "healthy", operations: ["responses"] }];
const ID_RESP_A = "openai/responses/route-resp-a";
const ID_RESP_B = "openai/responses/route-resp-b";

const simulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_A, profile: IDENTITY_A, providers: PROVIDERS, routes: ROUTES, revision: "rev-sub-1" }] });
const revokedSimulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_B, profile: IDENTITY_B, providers: PROVIDERS, routes: ROUTES, revision: "rev-sub-2" }] });
const uncertainSimulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_C, profile: IDENTITY_C, providers: PROVIDERS, routes: ROUTES, revision: "rev-sub-3" }] });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const revokedServer = await startSimulatorOrigin(revokedSimulator, certificate);
const uncertainServer = await startSimulatorOrigin(uncertainSimulator, certificate);
const origin = originServer.origin;
const revokedOrigin = revokedServer.origin;
const uncertainOrigin = uncertainServer.origin;
const accountA = gatewayCredentialAccount(origin, IDENTITY_A);
const accountB = gatewayCredentialAccount(revokedOrigin, IDENTITY_B);
const accountC = gatewayCredentialAccount(uncertainOrigin, IDENTITY_C);
const vaultFile = path.join(sandbox, "test-vault.json");
const ledgerFile = path.join(sandbox, "ledger.jsonl");
const agentDir = path.join(sandbox, "agent");

const SESSIONS = ["sub-parent", "sub-budget", "sub-alt", "sub-revoked", "sub-uncertain", "sub-isolated", "sub-direct", "sub-tui"];
for (const session of SESSIONS) seedSyntheticSession(sandbox, session, "Seed conversation message.");
const vaultService = {};
for (const session of ["sub-parent", "sub-budget", "sub-alt", "sub-tui"]) vaultService[gatewayProfileAccount(session)] = JSON.stringify({ origin, account: accountA });
vaultService[gatewayProfileAccount("sub-revoked")] = JSON.stringify({ origin: revokedOrigin, account: accountB });
vaultService[gatewayProfileAccount("sub-uncertain")] = JSON.stringify({ origin: uncertainOrigin, account: accountC });
vaultService[`credential:${accountA}`] = TOKEN_A;
vaultService[`credential:${accountB}`] = TOKEN_B;
vaultService[`credential:${accountC}`] = TOKEN_C;
fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": vaultService }), { mode: 0o600 });
fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({
  theme: "dark",
  retry: { enabled: true, maxRetries: 2, baseDelayMs: 15, maxAgentDelayMs: 2_000, provider: { maxRetries: 2, maxRetryDelayMs: 200 } },
  compaction: { enabled: true, reserveTokens: 16, keepRecentTokens: 1 },
}, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: LOCAL_DIRECT_KEY } }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "models.json"), `${JSON.stringify({
  providers: {
    refuseless: {
      baseUrl: `${origin}/v1`,
      api: "openai-completions",
      apiKey: LOCAL_REFUSELESS_KEY,
      models: [{
        id: "deepseek-v4.1-flash-1214", name: "Synthetic Refuseless", reasoning: true, input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096,
      }],
    },
  },
}, null, 2)}\n`);
fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
const wrapperExtensions = {
  "gateway-fixture.ts": path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts"),
  "model-fallback.ts": path.join(repoRoot, "extensions/model-fallback.ts"),
  "deep-fast.ts": path.join(repoRoot, "extensions/deep-fast.ts"),
  "gateway-spawn.ts": path.join(repoRoot, "extensions/test/fixtures/gateway-subagent-spawn-extension.ts"),
};
for (const [name, target] of Object.entries(wrapperExtensions)) {
  fs.writeFileSync(path.join(agentDir, "extensions", name), `import register from ${JSON.stringify(target)};\nexport default register;\n`);
}
const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);
const guard = networkGuardEnvironment(sandbox);

function piEnv(overrides = {}) {
  return {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    PI_GATEWAY_URL: origin,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultFile,
    PI_GATEWAY_TEST_LEDGER_FILE: ledgerFile,
    ...guard.env,
    ...overrides,
  };
}
function directEnv() {
  const env = piEnv();
  delete env.PI_GATEWAY_URL;
  return env;
}

const transcripts = [];
const processes = [];
const baseFlags = ["--offline", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates"];
const spawnFlags = [...baseFlags, "--tools", "spawn_child"];
const noToolsFlags = [...baseFlags, "--no-tools"];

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

function createRpcSession({ sessionId, env, flags = noToolsFlags, label }) {
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...flags, "--session-id", sessionId], {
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
    const id = payload.id ?? `synthetic-request-${++sequence}`;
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
      if (Date.now() > deadline) {
        throw new Error(`${label}: timed out waiting for ${waitLabel}. ${redact(stderrText.slice(-1200))}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  async function promptAndSettle(message, timeoutMs = 30_000) {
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
  async function setModel(modelId, provider = "gateway") {
    const response = await request({ type: "set_model", provider, modelId });
    assert.equal(response.success, true, `${label}: set_model failed: ${redact(JSON.stringify(response))}`);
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
  return { request, prompt, promptAndSettle, refreshCatalog, setModel, waitFor, close, records, child };
}

function startupSteps(extra = []) {
  return [
    { waitFor: "Press ctrl+o to show full startup help", timeoutMs: 25_000 },
    { sleepMs: 200 },
    ...extra,
    { send: "\u0004" },
  ];
}

async function runTui({ sessionId, env, steps, label, flags = noToolsFlags }) {
  const transcriptPath = path.join(sandbox, `subagents-tui-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...flags, "--session-id", sessionId],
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

function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function responsesSseText(text, id = "resp_pi", usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }) {
  return frames([
    ["", { type: "response.created", response: { id } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_pi", role: "assistant", content: [] } }],
    ["", { type: "response.output_text.delta", output_index: 0, delta: text }],
    ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_pi", role: "assistant", content: [{ type: "output_text", text }] } }],
    ["", { type: "response.completed", response: { id, status: "completed", output: [], usage } }],
  ]);
}
function toolCallsSse(calls, id = "resp_calls") {
  const entries = [["", { type: "response.created", response: { id } }]];
  calls.forEach((call, index) => {
    entries.push(["", { type: "response.output_item.added", output_index: index, item: { type: "function_call", id: `fc_${call.call_id}`, call_id: call.call_id, name: call.name, arguments: "" } }]);
    entries.push(["", { type: "response.function_call_arguments.delta", output_index: index, delta: JSON.stringify(call.args) }]);
    entries.push(["", { type: "response.output_item.done", output_index: index, item: { type: "function_call", id: `fc_${call.call_id}`, call_id: call.call_id, name: call.name, arguments: JSON.stringify(call.args) } }]);
  });
  entries.push(["", { type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]);
  return frames(entries);
}
function inputItems(body) {
  return Array.isArray(body?.input) ? body.input : Array.isArray(body?.messages) ? body.messages : [];
}
function userTexts(body) {
  return inputItems(body)
    .filter((item) => item?.role === "user")
    .map((item) => (typeof item.content === "string" ? item.content : Array.isArray(item.content) ? item.content.map((block) => block?.text ?? "").join(" ") : ""))
    .join(" | ");
}
function lastUserText(body) {
  const texts = inputItems(body)
    .filter((item) => item?.role === "user")
    .map((item) => (typeof item.content === "string" ? item.content : Array.isArray(item.content) ? item.content.map((block) => block?.text ?? "").join(" ") : ""));
  return texts.at(-1) ?? "";
}
function hasFunctionCallOutput(body) {
  return inputItems(body).some((item) => item?.type === "function_call_output");
}
function assistantEnds(rpc, fromIndex) {
  return rpc.records.slice(fromIndex).filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
}
function messageText(message) {
  return (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("");
}
function assertNonRetryableGatewayMessage(message, label) {
  assert.equal(typeof message.errorMessage, "string", `${label}: missing error message`);
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(message.errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${message.errorMessage}`);
  }
  assert.equal(isRetryableAssistantError(message), false, `${label}: PI classifier accepted retry: ${message.errorMessage}`);
  assert.match(message.errorMessage, /no automatic retry/i, `${label}: missing no automatic retry marker`);
}
function readLedgerRecords() {
  if (!fs.existsSync(ledgerFile)) return [];
  const byId = new Map();
  for (const line of fs.readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean)) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record?.id) continue;
    byId.set(record.id, { ...(byId.get(record.id) ?? {}), ...record });
  }
  return [...byId.values()];
}

console.log("gateway subagents real PI: a parent and two delegated children share the holder limit with distinct identities");
{
  const rpc = createRpcSession({ sessionId: "sub-parent", env: piEnv(), flags: spawnFlags, label: "subagents-rpc-parent" });
  try {
    await rpc.refreshCatalog();
    const deepFast = await rpc.prompt("/deep-fast status");
    const deepFastNotice = deepFast.notifications.at(-1);
    assert.ok(deepFastNotice && /inactive while Gateway access is configured/.test(deepFastNotice.message), `gateway mode did not announce deep-fast inactivity: ${redact(JSON.stringify(deepFast.notifications))}`);
    await rpc.setModel(ID_RESP_A);

    simulator.setInference((call) => {
      const text = userTexts(call.body);
      if (hasFunctionCallOutput(call.body)) return sseResponse(responsesSseText("parent final answer", "resp_parent_final"));
      if (text.includes("delegate two children")) {
        return sseResponse(toolCallsSse([
          { call_id: "call_child_1", name: "spawn_child", args: { prompt: "child one task" } },
          { call_id: "call_child_2", name: "spawn_child", args: { prompt: "child two task" } },
        ]));
      }
      if (lastUserText(call.body) === "child one task") return sseResponse(responsesSseText("child one done", "resp_child_1"));
      if (lastUserText(call.body) === "child two task") return sseResponse(responsesSseText("child two done", "resp_child_2"));
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });

    const mark = simulator.inferenceRequests().length;
    const { start } = await rpc.promptAndSettle("delegate two children", 45_000);
    const slice = rpc.records.slice(start);
    const toolEnds = slice.filter((record) => record.type === "tool_execution_end" && record.toolName === "spawn_child");
    assert.equal(toolEnds.length, 2, "the parent did not run both child delegations");
    assert.equal(toolEnds.every((record) => record.isError === false), true, `a delegated child failed: ${redact(JSON.stringify(toolEnds.map((record) => record.result)))}`);
    const childResults = toolEnds.map((record) => ({ text: record.result?.content?.map((block) => block?.text ?? "").join("") ?? "", sessionId: record.result?.details?.sessionId }));
    const resultOne = childResults.find((result) => result.text.includes("child one done"));
    const resultTwo = childResults.find((result) => result.text.includes("child two done"));
    assert.ok(resultOne, "child one did not answer through the delegated route");
    assert.ok(resultTwo, "child two did not answer through the delegated route");
    assert.equal(typeof resultOne.sessionId, "string");
    assert.equal(typeof resultTwo.sessionId, "string");
    assert.notEqual(resultOne.sessionId, resultTwo.sessionId, "sibling children did not receive distinct session identities");
    assert.notEqual(resultOne.sessionId, "sub-parent", "the child reused the parent session identity");
    const finalMessages = assistantEnds(rpc, start);
    assert.equal(finalMessages.at(-1).stopReason, "stop");
    assert.equal(messageText(finalMessages.at(-1)), "parent final answer");

    const calls = simulator.inferenceRequests().slice(mark);
    assert.equal(calls.length, 4, `expected four delegated inference attempts, saw ${calls.length}`);
    assert.equal(calls.every((call) => call.provider === "openai" && call.operation === "responses"), true);
    assert.equal(calls.every((call) => call.authorization === `Bearer ${TOKEN_A}`), true, "delegated attempts stopped using the holder credential");
    assert.equal(new Set(calls.map((call) => call.idempotencyKey)).size, calls.length, "delegated attempts repeated an idempotency key");
    assert.equal(new Set(calls.map((call) => call.requestId)).size, calls.length, "delegated attempts repeated a request id");
    const parentInitial = calls.find((call) => userTexts(call.body).includes("delegate two children") && !hasFunctionCallOutput(call.body));
    const parentFollow = calls.find((call) => userTexts(call.body).includes("delegate two children") && hasFunctionCallOutput(call.body));
    const childOne = calls.find((call) => lastUserText(call.body) === "child one task");
    const childTwo = calls.find((call) => lastUserText(call.body) === "child two task");
    assert.ok(parentInitial && parentFollow && childOne && childTwo, "a delegated attempt is missing from the gateway traffic");
    for (const [label, call, sessionId] of [["child one", childOne, resultOne.sessionId], ["child two", childTwo, resultTwo.sessionId]]) {
      assert.equal(call.routeId, "route-resp-a", `${label}: wrong authorized route`);
      const raw = call.rawBody;
      const promptText = JSON.stringify(inputItems(call.body));
      assert.equal(raw.includes("delegate two children"), false, `${label}: parent conversation leaked into the child request`);
      assert.equal(raw.includes("sub-parent"), false, `${label}: parent session id leaked into the prompt`);
      assert.equal(promptText.includes(sessionId), false, `${label}: delegation metadata changed the prompt prefix`);
      assert.equal(promptText.includes("parentSessionId") || promptText.includes("delegated"), false, `${label}: delegation metadata reached the prompt`);
      assert.equal(raw.includes("parentSessionId") || raw.includes("\"delegated\""), false, `${label}: delegation metadata reached the request body`);
      assert.equal(raw.includes(TOKEN_A) || raw.includes("ana@example.invalid"), false, `${label}: a secret reached the request body`);
      const texts = inputItems(call.body).filter((item) => item?.role === "user").map((item) => (typeof item.content === "string" ? item.content : Array.isArray(item.content) ? item.content.map((block) => block?.text ?? "").join(" ") : ""));
      assert.deepEqual(texts, [label === "child one" ? "child one task" : "child two task"], `${label}: the child request carried a foreign history`);
    }
    assert.notEqual(childOne.idempotencyKey, childTwo.idempotencyKey);
    assert.notEqual(parentInitial.idempotencyKey, parentFollow.idempotencyKey);
    assert.notEqual(childOne.body.prompt_cache_key, childTwo.body.prompt_cache_key, "sibling children shared a cache affinity key");
    assert.notEqual(childOne.body.prompt_cache_key, parentInitial.body.prompt_cache_key, "a child shared the parent cache affinity key");
    assert.equal(parentInitial.body.prompt_cache_key, parentFollow.body.prompt_cache_key, "the parent lost its own cache affinity key");

    const ledger = readLedgerRecords();
    const parentRecords = ledger.filter((record) => record.sessionId === "sub-parent");
    assert.ok(parentRecords.length >= 2, "the parent attempts are missing from the gateway ledger");
    assert.equal(parentRecords.every((record) => record.account === accountA && record.parentSessionId === undefined && record.delegated !== true), true, "parent attribution drifted");
    for (const childId of [resultOne.sessionId, resultTwo.sessionId]) {
      const childRecords = ledger.filter((record) => record.sessionId === childId);
      assert.equal(childRecords.length, 1, `child ${childId} did not record one attributed attempt`);
      assert.equal(childRecords[0].parentSessionId, "sub-parent", "the child attempt was not linked to the parent request");
      assert.equal(childRecords[0].delegated, true, "the child attempt was not marked as delegated");
      assert.equal(childRecords[0].account, accountA, "the child attempt left the holder account");
      assert.equal(childRecords[0].route.routeId, "route-resp-a");
      assert.equal(childRecords[0].status, "completed");
    }
    const ledgerText = fs.readFileSync(ledgerFile, "utf8");
    assertNoSecrets(ledgerText, "gateway delegation ledger");

    const followStart = rpc.records.length;
    await rpc.request({ type: "prompt", message: "parent follow up" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: followStart, timeoutMs: 30_000, label: "parent follow up" });
    const followMessage = assistantEnds(rpc, followStart).at(-1);
    assert.equal(followMessage.provider, "gateway", "the parent left the Gateway after delegated children");
    assert.equal(followMessage.stopReason, "stop");
    assert.equal(messageText(followMessage), "parent final answer");
    await rpc.close();
    console.log("  parent and two children attributed without duplicate billing ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: exhausted budget and refused credential never reach a local account");
{
  const rpc = createRpcSession({ sessionId: "sub-budget", env: piEnv(), label: "subagents-rpc-budget" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel("luna", "fallback");
    simulator.setInference((call) => {
      const text = lastUserText(call.body);
      if (text.includes("budget chain probe") || text.includes("budget direct probe")) {
        return Response.json({ error: { code: "budget_exhausted", message: "A conexão não tem saldo suficiente para esta reserva.", binding_rule: "connection.week", retryable: false, request_id: "req-budget" } }, {
          status: 429, headers: { "x-request-id": "gw-budget" },
        });
      }
      return sseResponse(responsesSseText("unexpected", "resp_unexpected"));
    });
    const mark = simulator.inferenceRequests().length;
    const chainRun = await rpc.promptAndSettle("budget chain probe", 30_000);
    const chainCalls = simulator.inferenceRequests().slice(mark);
    assert.equal(chainCalls.length, 1, `a budget refusal sent ${chainCalls.length} attempts instead of one`);
    assert.equal(chainCalls[0].routeId, "route-resp-a", "the budget refusal advanced to another route");
    assert.equal(chainCalls[0].authorization, `Bearer ${TOKEN_A}`);
    const chainMessage = assistantEnds(rpc, chainRun.start).at(-1);
    assert.equal(chainMessage.stopReason, "error");
    assert.equal(chainMessage.provider, "gateway");
    assert.equal(chainMessage.model, ID_RESP_A);
    assertNonRetryableGatewayMessage(chainMessage, "fallback chain budget refusal");
    assert.match(chainMessage.errorMessage, /out of budget/i);
    assert.match(chainMessage.errorMessage, /budget_exhausted/);
    assert.match(chainMessage.errorMessage, /connection\.week/);
    assert.equal(chainMessage.errorMessage.includes("route-resp-b"), false, "the budget refusal tried another route");

    await rpc.setModel(ID_RESP_A);
    const directMark = simulator.inferenceRequests().length;
    const directRun = await rpc.promptAndSettle("budget direct probe", 30_000);
    const directCalls = simulator.inferenceRequests().slice(directMark);
    assert.equal(directCalls.length, 1, `a direct gateway budget refusal sent ${directCalls.length} attempts`);
    assert.equal(directCalls[0].authorization, `Bearer ${TOKEN_A}`);
    const directMessage = assistantEnds(rpc, directRun.start).at(-1);
    assert.equal(directMessage.stopReason, "error");
    assertNonRetryableGatewayMessage(directMessage, "direct gateway budget refusal");
    assert.match(directMessage.errorMessage, /budget_exhausted/);
    await rpc.close();
    console.log("  exhausted budget stays terminal and never touches the local account ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: a revoked credential blocks instead of switching accounts");
{
  const rpc = createRpcSession({ sessionId: "sub-revoked", env: piEnv(), label: "subagents-rpc-revoked" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    revokedSimulator.revoke(TOKEN_B);
    const inferenceRequests = (target) => target.requests().filter((entry) => entry.method === "POST" && entry.path.startsWith("/v1/inference/"));
    const mark = inferenceRequests(revokedSimulator).length;
    const revokedRun = await rpc.promptAndSettle("revoked probe", 30_000);
    const revokedCalls = inferenceRequests(revokedSimulator).slice(mark);
    assert.equal(revokedCalls.length, 1, `a revoked credential sent ${revokedCalls.length} attempts`);
    assert.equal(revokedCalls[0].authorization, `Bearer ${TOKEN_B}`);
    assert.equal(revokedCalls[0].status, 401);
    const revokedMessage = assistantEnds(rpc, revokedRun.start).at(-1);
    assert.equal(revokedMessage.stopReason, "error");
    assertNonRetryableGatewayMessage(revokedMessage, "revoked credential");
    assert.match(revokedMessage.errorMessage, /reauthenticate/i);
    assert.match(revokedMessage.errorMessage, /unauthorized/i);

    const chainMark = inferenceRequests(revokedSimulator).length;
    const mainMark = inferenceRequests(simulator).length;
    await rpc.setModel("luna", "fallback");
    const blockedRun = await rpc.promptAndSettle("revoked chain probe", 30_000);
    assert.equal(inferenceRequests(revokedSimulator).length, chainMark, "a blocked chain still sent a request to the revoked origin");
    assert.equal(inferenceRequests(simulator).length, mainMark, "a blocked chain sent a request to another gateway origin");
    const blockedMessage = assistantEnds(rpc, blockedRun.start).at(-1);
    assert.equal(blockedMessage.stopReason, "error");
    assert.match(blockedMessage.errorMessage, /Gateway access is configured/);
    assert.match(blockedMessage.errorMessage, /no eligible Gateway route|no authorized Gateway route/);
    assert.match(blockedMessage.errorMessage, /Direct providers stay unused/);
    assert.equal(isRetryableAssistantError(blockedMessage), false, "the blocked delegation message is retryable");
    await rpc.close();
    console.log("  revoked credential stayed terminal and blocked delegation ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: a pre-accept refusal may use an authorized alternative; uncertain or partial streams never switch");
{
  const rpc = createRpcSession({ sessionId: "sub-alt", env: piEnv(), label: "subagents-rpc-alternative" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel("luna", "fallback");
    simulator.setInference((call) => {
      const text = lastUserText(call.body);
      if (text.includes("alt probe")) {
        if (call.routeId === "route-resp-a") {
          return Response.json({ error: { code: "unavailable", message: "Provider dependency is down before acceptance.", retryable: false, request_id: "req-alt" } }, {
            status: 503, headers: { "x-request-id": "gw-alt-1" },
          });
        }
        return sseResponse(responsesSseText("alternative route answered", "resp_alt_2"), { "x-request-id": "gw-alt-2" });
      }
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const mark = simulator.inferenceRequests().length;
    const originMark = originServer.requests.length;
    const altRun = await rpc.promptAndSettle("alt probe", 30_000);
    const altCalls = simulator.inferenceRequests().slice(mark);
    assert.equal(altCalls.length, 2, `the pre-accept alternative used ${altCalls.length} attempts`);
    assert.deepEqual(altCalls.map((call) => call.routeId), ["route-resp-a", "route-resp-b"], "the pre-accept alternative did not use the authorized next route");
    assert.equal(altCalls.every((call) => call.authorization === `Bearer ${TOKEN_A}`), true, "the alternative left the holder credential");
    assert.notEqual(altCalls[0].idempotencyKey, altCalls[1].idempotencyKey);
    const originStatuses = originServer.requests.slice(originMark).filter((entry) => entry.method === "POST").map((entry) => entry.status);
    assert.deepEqual(originStatuses, [503, 200], "the origin did not see one refusal followed by the authorized alternative");
    const altMessages = assistantEnds(rpc, altRun.start);
    assert.equal(altMessages.filter((message) => message.stopReason === "error").length, 0, "the pre-accept refusal leaked to the caller instead of using the authorized alternative");
    const altFinal = altMessages.at(-1);
    assert.equal(altFinal.stopReason, "stop");
    assert.equal(altFinal.provider, "gateway");
    assert.equal(altFinal.model, ID_RESP_B, "the authorized alternative route did not serve the request");
    assert.equal(messageText(altFinal), "alternative route answered");
    const altLedger = readLedgerRecords().filter((record) => record.sessionId === "sub-alt");
    const refusedAttempt = altLedger.find((record) => record.status === "error" && record.route?.routeId === "route-resp-a");
    const alternativeAttempt = altLedger.find((record) => record.status === "completed" && record.route?.routeId === "route-resp-b");
    assert.ok(refusedAttempt, "the refused pre-accept attempt is missing from the gateway ledger");
    assert.equal(refusedAttempt.diagnostic?.code, "unavailable");
    assert.equal(refusedAttempt.diagnostic?.ambiguous, false);
    assert.ok(alternativeAttempt, "the authorized alternative attempt is missing from the gateway ledger");
    assert.equal(altLedger.every((record) => record.account === accountA), true, "the alternative attempt left the holder account");
    await rpc.close();
    console.log("  pre-accept refusal moved to the expressly authorized alternative ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }

  const uncertain = createRpcSession({ sessionId: "sub-uncertain", env: piEnv(), label: "subagents-rpc-uncertain" });
  try {
    await uncertain.refreshCatalog();
    await uncertain.setModel("luna", "fallback");
    const inferenceRequests = (target) => target.requests().filter((entry) => entry.method === "POST" && entry.path.startsWith("/v1/inference/"));
    const mark = inferenceRequests(uncertainSimulator).length;
    const originMark = uncertainServer.requests.length;
    uncertainServer.setIntercept((entry) => (entry.url.includes("/v1/inference/") ? { destroy: true } : undefined));
    const uncertainRun = await uncertain.promptAndSettle("uncertain probe", 30_000);
    const attempted = inferenceRequests(uncertainSimulator).slice(mark);
    assert.equal(attempted.length, 0, "a destroyed connection still reached the synthetic origin handler");
    const originAttempts = uncertainServer.requests.slice(originMark).filter((entry) => entry.method === "POST");
    assert.equal(originAttempts.length, 1, `an uncertain accept attempted ${originAttempts.length} requests`);
    assert.equal(originAttempts[0].status, 0, "the uncertain attempt was not an interrupted connection");
    const uncertainMessage = assistantEnds(uncertain, uncertainRun.start).at(-1);
    assert.equal(uncertainMessage.stopReason, "error");
    assertNonRetryableGatewayMessage(uncertainMessage, "uncertain accept");
    assert.match(uncertainMessage.errorMessage, /ambiguous outcome/i);
    assert.match(uncertainMessage.errorMessage, /Inspect the request by Idempotency-Key/i);
    assert.match(uncertainMessage.errorMessage, /\[network\]/);
    uncertainServer.clearIntercept();

    uncertainSimulator.setInference((call) => {
      const text = lastUserText(call.body);
      if (text.includes("content probe")) {
        return sseResponse(frames([
          ["", { type: "response.created", response: { id: "resp_content_1" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_content", role: "assistant", content: [] } }],
          ["", { type: "response.output_text.delta", output_index: 0, delta: "parcial" }],
        ]), { "x-request-id": "gw-content-1" });
      }
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const contentMark = uncertainSimulator.inferenceRequests().length;
    const contentRun = await uncertain.promptAndSettle("content probe", 30_000);
    const contentCalls = uncertainSimulator.inferenceRequests().slice(contentMark);
    assert.equal(contentCalls.length, 1, `a post-content failure switched model across ${contentCalls.length} attempts`);
    assert.equal(contentCalls[0].routeId, "route-resp-a", "a post-content failure advanced to another route");
    const contentMessage = assistantEnds(uncertain, contentRun.start).at(-1);
    assert.equal(contentMessage.stopReason, "error");
    assertNonRetryableGatewayMessage(contentMessage, "post-content failure");
    assert.match(contentMessage.errorMessage, /Gateway response incomplete after HTTP 200/);
    assert.match(contentMessage.errorMessage, /incomplete_response/);
    assert.match(contentMessage.errorMessage, /Idempotency-Key/);
    await uncertain.close();
    console.log("  uncertain accept and post-content failures never switched model ok");
  } catch (error) {
    await uncertain.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: isolated worker without profile fails clearly; direct PI keeps original chains");
{
  const isolated = createRpcSession({ sessionId: "sub-isolated", env: piEnv(), label: "subagents-rpc-isolated" });
  try {
    const refresh = await isolated.prompt("/gateway refresh");
    assert.equal(refresh.notifications.some((notification) => /Configure a Gateway device credential with \/gateway login/.test(notification.message)), true, `the isolated worker did not explain the missing credential: ${redact(JSON.stringify(refresh.notifications))}`);
    await isolated.setModel("luna", "fallback");
    const mark = simulator.inferenceRequests().length;
    const run = await isolated.promptAndSettle("isolated probe", 30_000);
    assert.equal(simulator.inferenceRequests().length, mark, "the isolated worker reached the Gateway without a profile");
    const message = assistantEnds(isolated, run.start).at(-1);
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage, /Gateway access is configured/);
    assert.match(message.errorMessage, /no eligible Gateway route|no authorized Gateway route/);
    assert.match(message.errorMessage, /Direct providers stay unused/);
    assert.match(message.errorMessage, /\/gateway login/);
    for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
      assert.equal(pattern.test(message.errorMessage), false, `isolated block message matched retryable pattern ${pattern}`);
    }
    assert.equal(isRetryableAssistantError(message), false, "the isolated block message was retryable");
    await isolated.close();
    console.log("  isolated corporate worker blocked without a direct default ok");
  } catch (error) {
    await isolated.close().catch(() => undefined);
    throw error;
  }

  const direct = createRpcSession({ sessionId: "sub-direct", env: directEnv(), label: "subagents-rpc-direct" });
  try {
    await direct.setModel("child", "fallback");
    const mark = simulator.inferenceRequests().length;
    const originMark = originServer.requests.length;
    const run = await direct.promptAndSettle("direct probe", 30_000);
    const added = originServer.requests.slice(originMark).filter((entry) => entry.method === "POST");
    assert.equal(added.length, 1, `direct mode sent ${added.length} provider requests`);
    assert.equal(added[0].url, "/v1/chat/completions", "direct mode did not use the configured direct provider");
    assert.equal(added[0].authorization, `Bearer ${LOCAL_REFUSELESS_KEY}`, "direct mode did not use the direct provider credential");
    assert.equal(simulator.inferenceRequests().length, mark, "direct mode sent a Gateway inference request");
    const directRecords = simulator.requests().filter((entry) => entry.path === "/v1/chat/completions");
    assert.equal(directRecords.at(-1)?.authorization, `Bearer ${LOCAL_REFUSELESS_KEY}`);
    assert.equal(directRecords.at(-1)?.status, 401, "the synthetic direct provider rejected the synthetic direct credential");
    const messages = assistantEnds(direct, run.start);
    assert.ok(messages.length >= 1, "direct mode produced no assistant message");
    assert.equal(messages.at(-1).provider, "refuseless", "direct mode did not keep the original direct chain");
    await direct.close();
    console.log("  direct PI outside corporate mode kept the original chain ok");
  } catch (error) {
    await direct.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: TUI renders gateway deep-fast status and a terminal budget refusal");
{
  simulator.setInference((call) => {
    const text = lastUserText(call.body);
    if (text.includes("tui budget probe")) {
      return Response.json({ error: { code: "budget_exhausted", message: "Sem saldo para a TUI.", binding_rule: "connection.week", retryable: false, request_id: "gw-tui-budget" } }, {
        status: 429, headers: { "x-request-id": "gw-tui-budget" },
      });
    }
    return sseResponse(responsesSseText("unexpected", "resp_other"));
  });
  const mark = simulator.inferenceRequests().length;
  const tui = await runTui({
    sessionId: "sub-tui",
    env: piEnv(),
    label: "subagents-tui",
    steps: startupSteps([
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 20_000 },
      { send: "/model gateway/openai/responses/route-resp-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/deep-fast status\r" },
      { waitFor: "inactive while Gateway access is configured", timeoutMs: 8_000 },
      { sleepMs: 300 },
      { send: "tui budget probe\r" },
      { waitFor: "budget_exhausted", timeoutMs: 20_000 },
      { sleepMs: 400 },
    ]),
  });
  const flat = tui.transcript
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\s+/g, " ");
  assert.equal(flat.includes("inactive while Gateway access is configured"), true, "the TUI did not announce the Gateway deep-fast policy");
  assert.equal(flat.includes("budget_exhausted"), true, "the TUI did not render the budget refusal");
  assert.equal(flat.includes("out of budget"), true);
  assert.match(flat, /no automatic retry/i);
  assert.equal(flat.includes(ID_RESP_A), true, "the TUI did not select the Gateway model");
  const added = simulator.inferenceRequests().slice(mark);
  assert.equal(added.length, 1, `the TUI budget conversation sent ${added.length} inference requests instead of one`);
  assert.equal(added[0].authorization, `Bearer ${TOKEN_A}`);
  assert.equal(added[0].rawBody.includes(TOKEN_A), false);
  await originServer.close();
  await revokedServer.close();
  await uncertainServer.close();
  console.log("  real PI TUI gateway policy and refusal ok");
}

assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
guard.assertNoViolations();
for (const process of processes) {
  if (process.exitCode === null) process.kill("SIGKILL");
}
for (const entry of transcripts) {
  for (const [field, value] of Object.entries(entry)) {
    if (typeof value === "string") assertNoSecrets(value, `transcript ${entry.label}.${field}`);
  }
}
console.log("gateway subagents TUI/RPC smoke: PASS");
