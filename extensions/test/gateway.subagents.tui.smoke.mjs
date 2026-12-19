import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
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
const { readGatewaySessionPolicy, readDelegationGrant, gatewayDelegationsDir } = await jiti.import(path.join(repoRoot, "extensions/gateway/delegation.ts"));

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

const SESSIONS = [
  "sub-parent", "sub-budget", "sub-alt", "sub-revoked", "sub-uncertain", "sub-isolated", "sub-direct", "sub-tui",
  "sub-proc-parent", "sub-proc-child-1", "sub-proc-child-2", "sub-forged", "sub-failclosed", "sub-credloss", "sub-refreshload",
  "sub-crash-parent", "sub-crash-child", "sub-shut-parent", "sub-shut-child", "sub-inject-parent", "sub-inject-child",
  "sub-pause-parent", "sub-pause-child", "sub-pause-child2",
];
const sessionFiles = {};
for (const session of SESSIONS) sessionFiles[session] = seedSyntheticSession(sandbox, session, "Seed conversation message.");
const seededLines = fs.readFileSync(sessionFiles["sub-forged"], "utf8").split("\n").filter(Boolean);
fs.writeFileSync(sessionFiles["sub-forged"], [
  JSON.stringify({ type: "session", version: 3, id: "sub-forged", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, parentSession: sessionFiles["sub-proc-parent"] }),
  ...seededLines.slice(1),
].join("\n") + "\n");
const vaultService = {};
for (const session of [
  "sub-parent", "sub-budget", "sub-alt", "sub-tui", "sub-proc-parent", "sub-failclosed", "sub-credloss", "sub-refreshload",
  "sub-crash-parent", "sub-shut-parent", "sub-inject-parent", "sub-pause-parent",
]) vaultService[gatewayProfileAccount(session)] = JSON.stringify({ origin, account: accountA });
vaultService[gatewayProfileAccount("sub-revoked")] = JSON.stringify({ origin: revokedOrigin, account: accountB });
vaultService[gatewayProfileAccount("sub-uncertain")] = JSON.stringify({ origin: uncertainOrigin, account: accountC });
vaultService[`credential:${accountA}`] = TOKEN_A;
vaultService[`credential:${accountB}`] = TOKEN_B;
vaultService[`credential:${accountC}`] = TOKEN_C;
fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": vaultService }), { mode: 0o600 });
const vaultSnapshot = fs.readFileSync(vaultFile, "utf8");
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
  "a-early-env-probe.ts": path.join(repoRoot, "extensions/test/fixtures/a-early-env-probe.ts"),
  "gateway-fixture.ts": path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts"),
  "gateway-spawn.ts": path.join(repoRoot, "extensions/test/fixtures/gateway-subagent-spawn-extension.ts"),
  "model-fallback.ts": path.join(repoRoot, "extensions/model-fallback.ts"),
  "deep-fast.ts": path.join(repoRoot, "extensions/deep-fast.ts"),
  "z-after-env-probe.ts": path.join(repoRoot, "extensions/test/fixtures/z-after-env-probe.ts"),
};
for (const [name, target] of Object.entries(wrapperExtensions)) {
  fs.writeFileSync(path.join(agentDir, "extensions", name), `import register from ${JSON.stringify(target)};\nexport default register;\n`);
}
fs.writeFileSync(path.join(agentDir, "extensions", "package.json"), `${JSON.stringify({
  name: "gateway-test-extensions",
  version: "1.0.0",
  pi: { extensions: Object.keys(wrapperExtensions).map((name) => `./${name}`) },
}, null, 2)}\n`);
const testFifos = {};
for (const sid of ["sub-crash-child", "sub-shut-child"]) {
  const fifo = path.join(sandbox, `child-${sid}.stdin.fifo`);
  const made = spawnSync("mkfifo", [fifo]);
  if (made.status !== 0) throw new Error(`mkfifo failed for ${sid}: ${String(made.stderr)}`);
  testFifos[sid] = { path: fifo, fd: fs.openSync(fifo, fs.constants.O_RDWR) };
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
    PI_GATEWAY_TEST_CHILD_LOG_DIR: sandbox,
    PI_GATEWAY_TEST_ENV_PROBE_DIR: sandbox,
    PI_GATEWAY_DELEGATION_TTL_MS: "1500",
    PI_GATEWAY_DELEGATION_HEARTBEAT_MS: "400",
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
const processFlags = [...baseFlags, "--tools", "spawn_child,spawn_child_process,child_process_prompt,child_process_status,stop_child_process,delegation_token_probe"];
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

function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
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

console.log("gateway subagents real PI: delegated child process authenticates by grant and parent logout revokes and cancels");
{
  const rpc = createRpcSession({ sessionId: "sub-proc-parent", env: piEnv(), flags: processFlags, label: "subagents-rpc-child-process" });
  let holdGate = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const originBase = originServer.requests.length;
    const artifactTexts = () => {
      const artifacts = {};
      const walk = (dir, prefix) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
          else artifacts[`${prefix}${entry.name}`] = fs.readFileSync(full, "utf8");
        }
      };
      walk(path.join(sandbox, "agent", "sessions"), "sessions/");
      for (const name of fs.readdirSync(sandbox)) {
        if (/^child-sub-proc-child-.*\.json$/.test(name)) artifacts[name] = fs.readFileSync(path.join(sandbox, name), "utf8");
        if (/^envprobe-.*\.json$/.test(name)) artifacts[name] = fs.readFileSync(path.join(sandbox, name), "utf8");
      }
      if (fs.existsSync(ledgerFile)) artifacts["ledger.jsonl"] = fs.readFileSync(ledgerFile, "utf8");
      if (fs.existsSync(vaultFile)) artifacts["vault.json"] = fs.readFileSync(vaultFile, "utf8");
      artifacts["rpc-records.json"] = JSON.stringify(rpc.records);
      artifacts["simulator-requests.json"] = JSON.stringify(simulator.requests());
      artifacts["simulator-inference.json"] = JSON.stringify(simulator.inferenceRequests());
      return artifacts;
    };
    const hex64ByArtifact = () => {
      const out = {};
      for (const [name, text] of Object.entries(artifactTexts())) out[name] = [...new Set(text.match(/[a-f0-9]{64}/g) ?? [])].slice(0, 120);
      return out;
    };
    const holdFrames = () => frames([
      ["", { type: "response.created", response: { id: "resp_child_hold" } }],
      ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_hold", role: "assistant", content: [] } }],
      ["", { type: "response.output_text.delta", output_index: 0, delta: "trabalho em andamento" }],
    ]);
    simulator.setInference((call) => {
      if (inputItems(call.body).at(-1)?.type === "function_call_output") return sseResponse(responsesSseText("parent acknowledged", "resp_parent_ack"));
      const text = lastUserText(call.body);
      if (text === "delegated child ok") return sseResponse(toolCallsSse([{ call_id: "call_proc_1", name: "spawn_child_process", args: { sessionId: "sub-proc-child-2", prompt: "child process task" } }]));
      if (text === "hold child") {
        return sseResponse(toolCallsSse([{
          call_id: "call_proc_2", name: "spawn_child_process",
          args: { sessionId: "sub-proc-child-1", prompt: "child process hold work", followUpPrompt: "child process after logout" },
        }]));
      }
      if (text === "child status 2") return sseResponse(toolCallsSse([{ call_id: "call_status_2", name: "child_process_status", args: { sessionId: "sub-proc-child-2" } }]));
      if (text === "child status 1") return sseResponse(toolCallsSse([{ call_id: "call_status_1", name: "child_process_status", args: { sessionId: "sub-proc-child-1" } }]));
      if (text === "token probe") return sseResponse(toolCallsSse([{ call_id: "call_probe", name: "delegation_token_probe", args: { hex64ByArtifact: hex64ByArtifact() } }]));
      if (text === "child process task") return sseResponse(responsesSseText("child process done", "resp_child_proc_done"));
      if (text === "child process hold work") {
        holdGate = createGate();
        const prefix = holdFrames();
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(prefix));
            await holdGate.promise;
            try { controller.close(); } catch { /* the child already cancelled the stream */ }
          },
        }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-hold" } });
      }
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const promptTool = async (message, toolName) => {
      const start = rpc.records.length;
      await rpc.request({ type: "prompt", message }, 30_000);
      await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: message });
      const ends = rpc.records.slice(start).filter((record) => record.type === "tool_execution_end" && record.toolName === toolName);
      return ends.at(-1)?.result?.content?.map((block) => block?.text ?? "").join("") ?? "";
    };
    const spawned = await promptTool("delegated child ok", "spawn_child_process");
    assert.match(spawned, /child process started for sub-proc-child-2/);
    let status = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const done = simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process task");
      if (done) break;
      await sleep(200);
    }
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const raw = await promptTool("child status 2", "child_process_status");
      try { status = JSON.parse(raw); } catch { status = null; }
      if (status?.messages?.some((message) => message.text.includes("child process done"))) break;
      await sleep(250);
    }
    assert.ok(status, "the child process status was not readable");
    const childDone = status.messages.find((message) => message.text.includes("child process done"));
    assert.ok(childDone, `the delegated child process did not answer through the Gateway: ${redact(JSON.stringify(status.messages))}`);
    assert.equal(childDone.provider, "gateway");
    assert.equal(childDone.model, ID_RESP_A);
    assert.equal(childDone.stopReason, "stop");
    const childTaskCall = simulator.inferenceRequests().find((call) => lastUserText(call.body) === "child process task");
    assert.ok(childTaskCall, "the delegated child process did not reach the Gateway");
    assert.equal(childTaskCall.authorization, `Bearer ${TOKEN_A}`);
    assert.equal(childTaskCall.routeId, "route-resp-a");
    assertNoSecrets(`${status.stdout}\n${status.stderr}`, "child process output");
    const probeRaw = await promptTool("token probe", "delegation_token_probe");
    const probe = JSON.parse(probeRaw);
    assert.ok(Object.keys(probe.matches ?? {}).length > 0, "the token probe inspected no artifact");
    assert.deepEqual(Object.entries(probe.matches).filter(([, present]) => present).map(([name]) => name), [], "the delegation token leaked into an artifact");
    let envProbe = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const probeFile = path.join(sandbox, "envprobe-sub-proc-child-2.json");
      if (fs.existsSync(probeFile)) {
        try { envProbe = JSON.parse(fs.readFileSync(probeFile, "utf8")); } catch { envProbe = null; }
        if (envProbe) break;
      }
      await sleep(200);
    }
    assert.ok(envProbe, "the child subprocess environment probe did not run");
    assert.equal(envProbe.tokenPresent, false, "the delegation token leaked into a child subprocess environment");
    const readProbe = (name) => {
      const file = path.join(sandbox, name);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    };
    assert.equal(typeof status.pid, "number", "the child process id was not reported");
    const afterFactory = readProbe(`after-factory-${status.pid}.json`);
    assert.ok(afterFactory, "the after-loaded extension factory probe did not run in the delegated child process");
    assert.equal(afterFactory.tokenPresent, false, "an extension loaded after the Gateway still saw the delegation token at factory time");
    const afterSession = readProbe(`after-session-sub-proc-child-2-${status.pid}.json`);
    assert.ok(afterSession, "the after-loaded extension session_start probe did not run in the delegated child process");
    assert.equal(afterSession.tokenPresent, false, "an extension loaded after the Gateway saw the delegation token in session_start");
    const earlyFactory = readProbe(`early-factory-${status.pid}.json`);
    assert.ok(earlyFactory, "the early probe factory did not run in the delegated child process");
    assert.equal(earlyFactory.tokenPresent, true, "the ordered manifest did not load the early probe before the Gateway; the documented boundary requires trusted extensions loaded before the Gateway");
    const earlySession = readProbe(`early-session-sub-proc-child-2-${status.pid}.json`);
    assert.ok(earlySession, "the early probe session_start did not run in the delegated child process");
    assert.equal(earlySession.tokenPresent, false, "an early extension session_start saw the token after the Gateway factory removed it");
    const parentAfter = readProbe(`after-session-sub-proc-parent-${rpc.child.pid}.json`);
    assert.ok(parentAfter, "the parent probe session_start did not run");
    assert.equal(parentAfter.tokenPresent, false, "the parent process environment exposed a delegation token");

    const holdSpawn = await promptTool("hold child", "spawn_child_process");
    assert.match(holdSpawn, /child process started for sub-proc-child-1/);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process hold work")) break;
      await sleep(200);
    }
    assert.ok(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process hold work"), "the held child request never reached the Gateway");
    const originInference = () => originServer.requests.filter((entry) => entry.method === "POST" && entry.url.startsWith("/v1/inference/")).length;
    const beforeLogout = originInference();
    const logout = await rpc.prompt("/gateway logout");
    assert.equal(logout.notifications.some((notification) => /Gateway disconnected from this PI session/.test(notification.message)), true);
    const delegationDir = gatewayDelegationsDir(path.join(sandbox, "agent"));
    const grantFiles = fs.existsSync(delegationDir) ? fs.readdirSync(delegationDir).filter((name) => name.endsWith(".json")) : [];
    assert.ok(grantFiles.length > 0, "no delegation grant was written for the child process");
    const rawGrants = grantFiles.map((name) => JSON.parse(fs.readFileSync(path.join(delegationDir, name), "utf8")));
    assert.equal(rawGrants.every((grant) => typeof grant.revokedAt === "number"), true, "parent logout did not durably revoke every delegation grant");
    assert.equal(readGatewaySessionPolicy("sub-proc-parent"), false, "parent logout did not clear its durable Gateway policy");
    const childLog = () => {
      const file = path.join(sandbox, "child-sub-proc-child-1.json");
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    };
    let held = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      held = childLog();
      if (held?.messages?.length >= 2) break;
      await sleep(250);
    }
    assert.ok(held && held.messages.length >= 2, `the held child did not finish after revocation: ${redact(JSON.stringify(held?.messages ?? []))}`);
    const cancelledMessage = held.messages[0];
    assert.equal(["aborted", "error"].includes(cancelledMessage.stopReason), true, "the in-flight child work was not cancelled");
    assert.match(`${cancelledMessage.errorMessage ?? ""} ${cancelledMessage.text ?? ""}`, /cancel/i);
    const afterLogoutMessage = held.messages.at(-1);
    assert.equal(afterLogoutMessage.stopReason, "error", "the post-logout child request was not denied");
    assert.match(afterLogoutMessage.errorMessage ?? "", /Gateway delegation for this session is no longer valid|Gateway access is configured/);
    assert.equal(afterLogoutMessage.errorMessage.includes(TOKEN_A), false);
    const afterLogout = originInference();
    assert.equal(afterLogout, beforeLogout, "a request carrying the old credential left after the parent logout");
    assert.equal(originServer.requests.slice(originBase).some((entry) => entry.method === "POST" && entry.url.startsWith("/v1/chat/completions")), false, "a direct provider request left during the delegated flow");
    if (holdGate) holdGate.release();
    const closed = await rpc.close();
    assertNoSecrets(JSON.stringify(closed.records), "child process parent records");
    console.log("  delegated child process grant, revocation and cancellation ok");
  } catch (error) {
    if (holdGate) holdGate.release();
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }
}

console.log("gateway subagents real PI: forged session header resolves no credential");
{
  const rpc = createRpcSession({ sessionId: "sub-forged", env: piEnv(), flags: noToolsFlags, label: "subagents-rpc-forged" });
  try {
    const status = await rpc.prompt("/gateway status");
    assert.equal(status.notifications.some((notification) => /Configure a Gateway device credential with \/gateway login/.test(notification.message)), true, `a forged session header resolved a credential: ${redact(JSON.stringify(status.notifications))}`);
    assert.equal(status.notifications.some((notification) => /Connected to/.test(notification.message)), false);
    assert.equal(readGatewaySessionPolicy("sub-forged"), false, "a forged session acquired a durable Gateway policy");
    const policyDir = path.join(sandbox, "agent", "gateway", "policy");
    const forgedPolicyFile = path.join(policyDir, `${createHash("sha256").update("sub-forged").digest("hex")}.json`);
    assert.equal(fs.existsSync(forgedPolicyFile), false);
    await rpc.setModel("luna", "fallback");
    const mark = simulator.inferenceRequests().length;
    const run = await rpc.promptAndSettle("forged header probe", 30_000);
    assert.equal(simulator.inferenceRequests().length, mark, "a forged session header reached the Gateway");
    const message = assistantEnds(rpc, run.start).at(-1);
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage, /Gateway access is configured/);
    assert.match(message.errorMessage, /Direct providers stay unused/);
    await rpc.close();
    console.log("  forged session header resolved no credential ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway subagents real PI: durable gateway policy fails closed without catalog or credential");
{
  const directEnv = () => {
    const env = piEnv();
    delete env.PI_GATEWAY_URL;
    return env;
  };
  const rpc = createRpcSession({ sessionId: "sub-failclosed", env: directEnv(), flags: noToolsFlags, label: "subagents-rpc-failclosed" });
  try {
    await rpc.refreshCatalog();
    assert.equal(readGatewaySessionPolicy("sub-failclosed"), true, "an established Gateway profile did not mark the durable policy");
    const unauthorize = { active: false };
    originServer.setIntercept((record) => {
      if (!unauthorize.active || record.method !== "GET" || !record.url.startsWith("/v1/models")) return undefined;
      return { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "unauthorized", message: "Synthetic credential revoked.", retryable: false } }) };
    });
    unauthorize.active = true;
    const refresh = await rpc.prompt("/gateway refresh");
    unauthorize.active = false;
    originServer.clearIntercept();
    assert.equal(refresh.notifications.some((notification) => /Gateway request failed|unauthorized|reauthenticate/i.test(notification.message)), true, "the unauthorized refresh was not reported");
    assert.equal(readGatewaySessionPolicy("sub-failclosed"), true, "an authorization loss is not an intentional logout and must keep the Gateway policy");
    await rpc.setModel("luna", "fallback");
    const mark = simulator.inferenceRequests().length;
    const originPosts = originServer.requests.filter((entry) => entry.method === "POST").length;
    const run = await rpc.promptAndSettle("fail closed probe", 30_000);
    assert.equal(simulator.inferenceRequests().length, mark, "the fail-closed fallback reached the Gateway");
    assert.equal(originServer.requests.filter((entry) => entry.method === "POST").length, originPosts, "the fail-closed fallback sent a provider request");
    const message = assistantEnds(rpc, run.start).at(-1);
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage, /Gateway access is configured/);
    assert.match(message.errorMessage, /Direct providers stay unused/);
    await rpc.close();
    console.log("  fail-closed fallback blocked during cleared catalog and lost credential ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }

  const seedRpc = createRpcSession({ sessionId: "sub-credloss", env: directEnv(), flags: noToolsFlags, label: "subagents-rpc-credloss-seed" });
  try {
    await seedRpc.refreshCatalog();
    assert.equal(readGatewaySessionPolicy("sub-credloss"), true, "the Gateway policy was not established before credential loss");
  } finally {
    await seedRpc.close().catch(() => undefined);
  }
  const stored = JSON.parse(fs.readFileSync(vaultFile, "utf8"));
  delete stored["pi.gateway.device.v1"][`credential:${accountA}`];
  fs.writeFileSync(vaultFile, JSON.stringify(stored), { mode: 0o600 });
  const credRpc = createRpcSession({ sessionId: "sub-credloss", env: directEnv(), flags: noToolsFlags, label: "subagents-rpc-credloss" });
  try {
    await credRpc.setModel("luna", "fallback");
    const mark = simulator.inferenceRequests().length;
    const originPosts = originServer.requests.filter((entry) => entry.method === "POST").length;
    const run = await credRpc.promptAndSettle("credential loss probe", 30_000);
    assert.equal(simulator.inferenceRequests().length, mark, "the credential-loss fallback reached the Gateway");
    assert.equal(originServer.requests.filter((entry) => entry.method === "POST").length, originPosts, "the credential-loss fallback sent a provider request");
    const message = assistantEnds(credRpc, run.start).at(-1);
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage, /Gateway access is configured|Gateway has no active profile/);
    await credRpc.close();
    console.log("  fail-closed fallback blocked on credential loss ok");
  } catch (error) {
    await credRpc.close().catch(() => undefined);
    throw error;
  } finally {
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }

  const gate = createGate();
  const gated = { active: true };
  originServer.setIntercept(async (record) => {
    if (gated.active && record.method === "GET" && (record.url.startsWith("/v1/models") || record.url.startsWith("/v1/providers"))) await gate.promise;
    return undefined;
  });
  simulator.setInference((call) => {
    if (lastUserText(call.body).includes("refresh in progress probe")) return sseResponse(responsesSseText("refresh route ok", "resp_refreshload"));
    return sseResponse(responsesSseText("unexpected", "resp_other"));
  });
  const loadRpc = createRpcSession({ sessionId: "sub-refreshload", env: directEnv(), flags: noToolsFlags, label: "subagents-rpc-refreshload" });
  try {
    const originBase = originServer.requests.length;
    await loadRpc.setModel("luna", "fallback");
    const start = loadRpc.records.length;
    await loadRpc.request({ type: "prompt", message: "refresh in progress probe" }, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(originServer.requests.slice(originBase).some((entry) => entry.method === "POST" && entry.url.startsWith("/v1/chat/completions")), false, "the fallback used a direct provider while the catalog refresh was in progress");
    assert.equal(originServer.requests.slice(originBase).some((entry) => entry.method === "POST" && entry.url.startsWith("/v1/inference/")), false, "the fallback sent a Gateway request before the catalog refresh completed");
    gate.release();
    await loadRpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: "refresh in progress settle" });
    const message = assistantEnds(loadRpc, start).at(-1);
    assert.equal(message.stopReason, "stop");
    assert.equal(message.provider, "gateway");
    assert.equal(messageText(message), "refresh route ok");
    await loadRpc.close();
    console.log("  fallback waited for the authorized refresh instead of a direct provider ok");
  } catch (error) {
    gate.release();
    await loadRpc.close().catch(() => undefined);
    throw error;
  } finally {
    gated.active = false;
    gate.release();
    originServer.clearIntercept();
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }
}

console.log("gateway subagents real PI: a crashed parent invalidates the child grant within seconds");
{
  const rpc = createRpcSession({ sessionId: "sub-crash-parent", env: piEnv(), flags: processFlags, label: "subagents-rpc-crash-parent" });
  let crashGate = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const childMessages = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.stdout`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).flatMap((line) => {
      try {
        const record = JSON.parse(line);
        return record.type === "message_end" && record.message?.role === "assistant" ? [record.message] : [];
      } catch {
        return [];
      }
    });
  };
  const childPid = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.pid`);
    return fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) || null : null;
  };
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference((call) => {
      if (inputItems(call.body).at(-1)?.type === "function_call_output") return sseResponse(responsesSseText("parent ack", "resp_ack"));
      const text = lastUserText(call.body);
      if (text === "crash spawn hold") return sseResponse(toolCallsSse([{
        call_id: "call_crash", name: "spawn_child_process",
        args: { sessionId: "sub-crash-child", prompt: "crash child hold", independent: true },
      }]));
      if (text === "crash child hold") {
        crashGate = createGate();
        const prefix = frames([
          ["", { type: "response.created", response: { id: "resp_crash_hold" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_chold", role: "assistant", content: [] } }],
          ["", { type: "response.output_text.delta", output_index: 0, delta: "trabalho" }],
        ]);
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(prefix));
            await crashGate.promise;
            try { controller.close(); } catch { /* the child cancelled the stream */ }
          },
        }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-crash-hold" } });
      }
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const start = rpc.records.length;
    await rpc.request({ type: "prompt", message: "crash spawn hold" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: "crash spawn hold" });
    const crashStdoutFile = path.join(sandbox, "child-sub-crash-child.stdout");
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (fs.existsSync(crashStdoutFile) && fs.existsSync(path.join(sandbox, "child-sub-crash-child.pid"))) break;
      await sleep(100);
    }
    fs.writeSync(testFifos["sub-crash-child"].fd, `${JSON.stringify({ type: "set_model", provider: "fallback", modelId: "luna" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const stdoutText = fs.existsSync(crashStdoutFile) ? fs.readFileSync(crashStdoutFile, "utf8") : "";
      if (stdoutText.includes('"command":"set_model"')) break;
      await sleep(100);
    }
    fs.writeSync(testFifos["sub-crash-child"].fd, `${JSON.stringify({ type: "prompt", message: "crash child hold" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (simulator.inferenceRequests().some((call) => lastUserText(call.body) === "crash child hold")) break;
      await sleep(200);
    }
    assert.ok(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "crash child hold"), "the held child request never reached the Gateway");
    const originInference = () => originServer.requests.filter((entry) => entry.method === "POST" && entry.url.startsWith("/v1/inference/")).length;
    const beforeKill = originInference();
    const exited = new Promise((resolve) => rpc.child.once("exit", resolve));
    const killedAt = Date.now();
    rpc.child.kill("SIGKILL");
    await exited;
    let messages = [];
    for (let attempt = 0; attempt < 120; attempt += 1) {
      messages = childMessages("sub-crash-child");
      if (messages.length >= 1) break;
      await sleep(200);
    }
    const elapsed = Date.now() - killedAt;
    assert.ok(messages.length >= 1, `the orphaned child kept the credential after the parent crash: ${redact(JSON.stringify(messages))}`);
    assert.ok(elapsed <= 12_000, `the orphaned child aborted only after ${elapsed} ms`);
    assert.equal(["aborted", "error"].includes(messages[0].stopReason), true, "the in-flight child work was not cancelled after the crash");
    assert.match(`${messages[0].errorMessage ?? ""} ${messageText(messages[0])}`, /cancel/i);
    fs.writeSync(testFifos["sub-crash-child"].fd, `${JSON.stringify({ type: "prompt", message: "child process after crash" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      messages = childMessages("sub-crash-child");
      if (messages.length >= 2) break;
      await sleep(200);
    }
    assert.ok(messages.length >= 2, `the orphaned child did not attempt the follow-up: ${redact(JSON.stringify(messages))}`);
    const afterCrash = messages.at(-1);
    assert.equal(afterCrash.stopReason, "error", "the orphaned child accepted a new request after the parent crash");
    assert.match(afterCrash.errorMessage ?? "", /Gateway delegation for this session is no longer valid|Gateway access is configured/);
    assert.equal(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process after crash"), false, "the orphaned child sent a request with the old credential");
    assert.equal(originInference(), beforeKill, "the orphaned child sent a request after the parent crash");
    if (crashGate) crashGate.release();
    console.log("  crashed parent invalidated the child grant and cancelled its work ok");
  } catch (error) {
    if (crashGate) crashGate.release();
    try { rpc.child.kill("SIGKILL"); } catch { /* already gone */ }
    throw error;
  } finally {
    const pid = childPid("sub-crash-child");
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }
}

console.log("gateway subagents real PI: an orderly parent shutdown revokes every grant");
{
  const rpc = createRpcSession({ sessionId: "sub-shut-parent", env: piEnv(), flags: processFlags, label: "subagents-rpc-shut-parent" });
  let shutGate = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const childMessages = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.stdout`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).flatMap((line) => {
      try {
        const record = JSON.parse(line);
        return record.type === "message_end" && record.message?.role === "assistant" ? [record.message] : [];
      } catch {
        return [];
      }
    });
  };
  const childPid = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.pid`);
    return fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) || null : null;
  };
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference((call) => {
      if (inputItems(call.body).at(-1)?.type === "function_call_output") return sseResponse(responsesSseText("parent ack", "resp_ack"));
      const text = lastUserText(call.body);
      if (text === "shutdown spawn hold") return sseResponse(toolCallsSse([{
        call_id: "call_shut", name: "spawn_child_process",
        args: { sessionId: "sub-shut-child", prompt: "shutdown child hold", independent: true },
      }]));
      if (text === "shutdown child hold") {
        shutGate = createGate();
        const prefix = frames([
          ["", { type: "response.created", response: { id: "resp_shut_hold" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_shold", role: "assistant", content: [] } }],
          ["", { type: "response.output_text.delta", output_index: 0, delta: "trabalho" }],
        ]);
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(prefix));
            await shutGate.promise;
            try { controller.close(); } catch { /* the child cancelled the stream */ }
          },
        }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-shut-hold" } });
      }
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const start = rpc.records.length;
    await rpc.request({ type: "prompt", message: "shutdown spawn hold" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: "shutdown spawn hold" });
    const shutStdoutFile = path.join(sandbox, "child-sub-shut-child.stdout");
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (fs.existsSync(shutStdoutFile) && fs.existsSync(path.join(sandbox, "child-sub-shut-child.pid"))) break;
      await sleep(100);
    }
    fs.writeSync(testFifos["sub-shut-child"].fd, `${JSON.stringify({ type: "set_model", provider: "fallback", modelId: "luna" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const stdoutText = fs.existsSync(shutStdoutFile) ? fs.readFileSync(shutStdoutFile, "utf8") : "";
      if (stdoutText.includes('"command":"set_model"')) break;
      await sleep(100);
    }
    fs.writeSync(testFifos["sub-shut-child"].fd, `${JSON.stringify({ type: "prompt", message: "shutdown child hold" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (simulator.inferenceRequests().some((call) => lastUserText(call.body) === "shutdown child hold")) break;
      await sleep(200);
    }
    assert.ok(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "shutdown child hold"), "the held child request never reached the Gateway");
    const originInference = () => originServer.requests.filter((entry) => entry.method === "POST" && entry.url.startsWith("/v1/inference/")).length;
    const beforeShutdown = originInference();
    await rpc.close();
    const delegationDir = gatewayDelegationsDir(path.join(sandbox, "agent"));
    const rawGrants = fs.existsSync(delegationDir)
      ? fs.readdirSync(delegationDir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(delegationDir, name), "utf8")))
      : [];
    const shutdownGrants = rawGrants.filter((grant) => grant.parentSessionId === "sub-shut-parent");
    assert.ok(shutdownGrants.length > 0, "no delegation grant existed for the orderly shutdown test");
    assert.equal(shutdownGrants.every((grant) => typeof grant.revokedAt === "number"), true, "the orderly parent shutdown did not revoke every grant");
    let messages = [];
    for (let attempt = 0; attempt < 60; attempt += 1) {
      messages = childMessages("sub-shut-child");
      if (messages.length >= 1) break;
      await sleep(200);
    }
    assert.ok(messages.length >= 1, `the child kept streaming after an orderly parent shutdown: ${redact(JSON.stringify(messages))}`);
    assert.equal(["aborted", "error"].includes(messages[0].stopReason), true, "the in-flight child work was not cancelled by the orderly shutdown");
    fs.writeSync(testFifos["sub-shut-child"].fd, `${JSON.stringify({ type: "prompt", message: "child process after shutdown" })}\n`);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      messages = childMessages("sub-shut-child");
      if (messages.length >= 2) break;
      await sleep(200);
    }
    assert.ok(messages.length >= 2, `the child did not attempt the follow-up after shutdown: ${redact(JSON.stringify(messages))}`);
    const afterShutdown = messages.at(-1);
    assert.equal(afterShutdown.stopReason, "error");
    assert.match(afterShutdown.errorMessage ?? "", /Gateway delegation for this session is no longer valid|Gateway access is configured/);
    assert.equal(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process after shutdown"), false, "the child sent a request after the orderly parent shutdown");
    assert.equal(originInference(), beforeShutdown, "the child sent a request after the orderly parent shutdown");
    if (shutGate) shutGate.release();
    console.log("  orderly parent shutdown revoked grants and cancelled child work ok");
  } catch (error) {
    if (shutGate) shutGate.release();
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    const pid = childPid("sub-shut-child");
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }
}

console.log("gateway subagents real PI: a revocation injected between the vault awaits denies the child");
{
  const rpc = createRpcSession({ sessionId: "sub-inject-parent", env: piEnv(), flags: processFlags, label: "subagents-rpc-inject-parent" });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const marker = path.join(sandbox, "inject-marker");
  const readChildLog = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  };
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference((call) => {
      if (inputItems(call.body).at(-1)?.type === "function_call_output") return sseResponse(responsesSseText("parent ack", "resp_ack"));
      const text = lastUserText(call.body);
      if (text === "inject spawn") return sseResponse(toolCallsSse([{
        call_id: "call_inject", name: "spawn_child_process",
        args: {
          sessionId: "sub-inject-child", prompt: "child process first ok", followUpPrompt: "child process after injection", followUpDelayMs: 3000,
          extraEnv: { PI_GATEWAY_TEST_VAULT_INJECT_MARKER: marker },
        },
      }]));
      if (text === "child process first ok") return sseResponse(responsesSseText("child first done", "resp_first_ok"));
      if (text === "child process after injection") return sseResponse(responsesSseText("injected success", "resp_injected"));
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const start = rpc.records.length;
    await rpc.request({ type: "prompt", message: "inject spawn" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: "inject spawn" });
    let firstDone = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      firstDone = readChildLog("sub-inject-child");
      if (firstDone?.messages?.some((message) => message.text?.includes("child first done"))) break;
      await sleep(200);
    }
    assert.ok(firstDone?.messages?.some((message) => message.text?.includes("child first done")), "the child first request did not succeed before the injection");
    fs.writeFileSync(marker, "revoke", { mode: 0o600 });
    let after = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      after = readChildLog("sub-inject-child");
      if (after?.messages?.length >= 2) break;
      await sleep(200);
    }
    assert.ok(after && after.messages.length >= 2, `the injected revocation did not deny the child: ${redact(JSON.stringify(after?.messages ?? []))}`);
    const denied = after.messages.at(-1);
    assert.equal(denied.stopReason, "error", "the child accepted a request after an injected revocation");
    assert.match(denied.errorMessage ?? "", /Gateway delegation for this session is no longer valid|Gateway access is configured/);
    assert.equal(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "child process after injection"), false, "the injected revocation still allowed a request with the credential");
    assert.equal(fs.existsSync(marker), false, "the injection marker was not consumed by the vault read");
    assert.equal(readDelegationGrant(null), undefined);
    const delegationDir = gatewayDelegationsDir(path.join(sandbox, "agent"));
    const rawGrants = fs.readdirSync(delegationDir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(delegationDir, name), "utf8")));
    const injectedGrants = rawGrants.filter((grant) => grant.parentSessionId === "sub-inject-parent");
    assert.ok(injectedGrants.length > 0, "no delegation grant existed for the injection test");
    assert.equal(injectedGrants.every((grant) => typeof grant.revokedAt === "number"), true, "the injected revocation did not record revokedAt");
    await rpc.close();
    console.log("  revocation injected between the vault awaits denied the child ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    const pid = readChildLog("sub-inject-child")?.pid;
    if (typeof pid === "number") { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
  }
}

console.log("gateway subagents real PI: an expired grant is never renewed by a resumed heartbeat");
{
  const pauseFile = path.join(sandbox, "heartbeat-pause");
  fs.writeFileSync(pauseFile, "paused", { mode: 0o600 });
  const parentEnv = {
    ...piEnv(),
    PI_GATEWAY_DELEGATION_TTL_MS: "4000",
    PI_GATEWAY_DELEGATION_HEARTBEAT_MS: "500",
    PI_GATEWAY_TEST_HEARTBEAT_PAUSE_FILE: pauseFile,
  };
  const rpc = createRpcSession({ sessionId: "sub-pause-parent", env: parentEnv, flags: processFlags, label: "subagents-rpc-pause-parent" });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const readChildLog = (sessionId) => {
    const file = path.join(sandbox, `child-${sessionId}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  };
  const grantsForParent = (parentSessionId) => {
    const dir = gatewayDelegationsDir(path.join(sandbox, "agent"));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith(".json"))
      .map((name) => ({ file: path.join(dir, name), grant: JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) }))
      .filter((entry) => entry.grant.parentSessionId === parentSessionId);
  };
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference((call) => {
      if (inputItems(call.body).at(-1)?.type === "function_call_output") return sseResponse(responsesSseText("parent ack", "resp_ack"));
      const text = lastUserText(call.body);
      if (text === "pause spawn") return sseResponse(toolCallsSse([{
        call_id: "call_pause", name: "spawn_child_process",
        args: { sessionId: "sub-pause-child", prompt: "pause child first", followUpPrompt: "pause child after expiry", followUpDelayMs: 6000 },
      }]));
      if (text === "pause child first") return sseResponse(responsesSseText("pause first done", "resp_pause_first"));
      if (text === "pause child after expiry") return sseResponse(responsesSseText("pause should not happen", "resp_pause_bad"));
      if (text === "pause resume probe") return sseResponse(toolCallsSse([{ call_id: "call_resume", name: "child_process_prompt", args: { sessionId: "sub-pause-child", message: "pause after resume" } }]));
      if (text === "pause after resume") return sseResponse(responsesSseText("pause resume should not happen", "resp_pause_bad2"));
      if (text === "pause spawn again") return sseResponse(toolCallsSse([{ call_id: "call_pause2", name: "spawn_child_process", args: { sessionId: "sub-pause-child2", prompt: "pause child new grant" } }]));
      if (text === "pause child new grant") return sseResponse(responsesSseText("pause new grant ok", "resp_pause_new"));
      return sseResponse(responsesSseText("unexpected", "resp_other"));
    });
    const start = rpc.records.length;
    await rpc.request({ type: "prompt", message: "pause spawn" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 30_000, label: "pause spawn" });
    let log = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      log = readChildLog("sub-pause-child");
      if (log?.messages?.some((message) => message.text?.includes("pause first done"))) break;
      await sleep(200);
    }
    assert.ok(log?.messages?.some((message) => message.text?.includes("pause first done")), "the child first request did not complete before the heartbeat pause");
    const pausedGrant = grantsForParent("sub-pause-parent");
    assert.equal(pausedGrant.length, 1, "expected one grant for the paused parent");
    assert.equal(pausedGrant[0].grant.revokedAt, null);
    for (let attempt = 0; attempt < 80; attempt += 1) {
      log = readChildLog("sub-pause-child");
      if (log?.messages?.length >= 2) break;
      await sleep(200);
    }
    assert.ok(log && log.messages.length >= 2, `the child did not deny the follow-up after the grant expired: ${redact(JSON.stringify(log?.messages ?? []))}`);
    const expiredMessage = log.messages.at(-1);
    assert.equal(expiredMessage.stopReason, "error");
    assert.match(expiredMessage.errorMessage ?? "", /Gateway delegation for this session is no longer valid|Gateway access is configured/);
    assert.equal(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "pause child after expiry"), false, "an expired grant still sent a request");
    const expiredGrant = grantsForParent("sub-pause-parent")[0];
    assert.ok(expiredGrant && expiredGrant.grant.expiresAt <= Date.now(), "the grant did not expire while the heartbeat was paused");
    const expiresAtWhilePaused = expiredGrant.grant.expiresAt;
    fs.rmSync(pauseFile, { force: true });
    await sleep(1400);
    const resumedGrant = grantsForParent("sub-pause-parent")[0];
    assert.equal(resumedGrant.grant.expiresAt, expiresAtWhilePaused, "the resumed heartbeat resurrected the expired grant");
    assert.equal(resumedGrant.grant.revokedAt, null);
    const resumeStart = rpc.records.length;
    await rpc.request({ type: "prompt", message: "pause resume probe" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: resumeStart, timeoutMs: 30_000, label: "pause resume probe" });
    let resumedLog = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      resumedLog = readChildLog("sub-pause-child");
      if (resumedLog?.messages?.length >= 3) break;
      await sleep(200);
    }
    assert.ok(resumedLog && resumedLog.messages.length >= 3, `the child did not deny the request after the heartbeat resumed: ${redact(JSON.stringify(resumedLog?.messages ?? []))}`);
    assert.equal(resumedLog.messages.at(-1).stopReason, "error");
    assert.equal(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "pause after resume"), false, "an expired grant was resurrected and sent a request after the heartbeat resumed");
    const newStart = rpc.records.length;
    await rpc.request({ type: "prompt", message: "pause spawn again" }, 30_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: newStart, timeoutMs: 30_000, label: "pause spawn again" });
    let newLog = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      newLog = readChildLog("sub-pause-child2");
      if (newLog?.messages?.some((message) => message.text?.includes("pause new grant ok"))) break;
      await sleep(200);
    }
    assert.ok(newLog?.messages?.some((message) => message.text?.includes("pause new grant ok")), `an explicit reissuance did not restore delegated access: ${redact(JSON.stringify(newLog?.messages ?? []))}`);
    assert.ok(simulator.inferenceRequests().some((call) => lastUserText(call.body) === "pause child new grant"), "the reissued grant did not reach the Gateway");
    const grantsAfterReissue = grantsForParent("sub-pause-parent");
    assert.equal(grantsAfterReissue.length, 2, "the explicit reissuance did not add a new grant");
    const liveGrants = grantsAfterReissue.filter((entry) => entry.grant.revokedAt === null && entry.grant.expiresAt > Date.now());
    assert.equal(liveGrants.length, 1, "exactly the reissued grant is live; the expired grant stays dead");
    assert.notEqual(liveGrants[0].grant.tokenHash, pausedGrant[0].grant.tokenHash, "the reissued grant reused the expired token hash");
    await rpc.close();
    console.log("  expired grant stayed dead across heartbeat resume and a new issuance restored access ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  } finally {
    fs.rmSync(pauseFile, { force: true });
    fs.writeFileSync(vaultFile, vaultSnapshot, { mode: 0o600 });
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
