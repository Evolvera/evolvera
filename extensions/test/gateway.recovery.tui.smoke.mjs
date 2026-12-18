import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(resolvePiSdkRoot(import.meta.url), "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { gatewayRecoveryCredentialRef } = await jiti.import(path.join(repoRoot, "extensions/gateway/recovery.ts"));
const {
  acquireRecoveryClaim,
  gatewayRecoveryClaimKey,
  readRecoveryClaim,
  releaseRecoveryClaim,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/recovery-claim.ts"));

const TOKEN_A = "synthetic-inference-device-token-a";
const TOKEN_A2 = "synthetic-inference-device-token-a2";
const TOKEN_B = "synthetic-inference-device-token-b";
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const IDENTITY_B = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };
const SECRETS = [TOKEN_A, TOKEN_A2, TOKEN_B, "ana@example.invalid", "bruno@example.invalid"];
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
const routeRespA = route({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" });
const routes = [routeRespA];
const providers = [{ id: "openai", health: "healthy", operations: ["responses"] }];
const simulator = createGatewaySimulator({
  accounts: [
    { credential: TOKEN_A, profile: IDENTITY_A, providers, routes, revision: "rev-rec-1" },
    { credential: TOKEN_A2, profile: IDENTITY_A, providers, routes, revision: "rev-rec-2" },
    { credential: TOKEN_B, profile: IDENTITY_B, providers, routes, revision: "rev-rec-3" },
  ],
});
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const accountA = gatewayCredentialAccount(origin, IDENTITY_A);
const accountB = gatewayCredentialAccount(origin, IDENTITY_B);
const agentDir = path.join(sandbox, "agent");
const vaultMain = path.join(sandbox, "test-vault-main.json");
const vaultPerson = path.join(sandbox, "test-vault-person.json");
const vaultCredential = path.join(sandbox, "test-vault-cred.json");
function writeVault(file, entries) {
  fs.writeFileSync(file, JSON.stringify({ "pi.gateway.device.v1": entries }), { mode: 0o600 });
}
function seedVaults(sessionIds) {
  const main = {};
  for (const session of sessionIds) main[gatewayProfileAccount(session)] = JSON.stringify({ origin, account: accountA });
  main[`credential:${accountA}`] = TOKEN_A;
  writeVault(vaultMain, main);
  writeVault(vaultPerson, {
    [gatewayProfileAccount("rec-person")]: JSON.stringify({ origin, account: accountB }),
    [`credential:${accountB}`]: TOKEN_B,
  });
  writeVault(vaultCredential, {
    [gatewayProfileAccount("rec-credential")]: JSON.stringify({ origin, account: accountA }),
    [`credential:${accountA}`]: TOKEN_A2,
  });
  writeVault(vaultMain, main);
}
const SESSIONS = [
  "rec-reopen-tool", "rec-reopen-noid", "rec-retry", "rec-noreplay", "rec-branch", "rec-person", "rec-credential",
  "rec-abort", "rec-concurrent", "rec-close", "rec-tui",
  "rec-tool-race", "rec-tool-race-2", "rec-claim-held", "rec-claim-stale", "rec-claim-live", "rec-branch-claim",
  "rec-cancel-reopen", "rec-cancel-concurrent", "rec-ambiguous",
];
for (const session of SESSIONS) seedSyntheticSession(sandbox, session, "Seed conversation message.");
seedVaults(SESSIONS);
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
  },
}, null, 2)}\n`);
fs.writeFileSync(path.join(sandbox, "notes.txt"), "TOOL-RESULT-BODY-123\n");
const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);
const guard = networkGuardEnvironment(sandbox);

function piEnv(overrides = {}) {
  return {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    PI_GATEWAY_URL: origin,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultMain,
    PI_GATEWAY_TEST_INFERENCE_TIMEOUT_MS: "500",
    PI_GATEWAY_TEST_RECOVERY_POLL_MS: "25",
    PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "5000",
    ...guard.env,
    ...overrides,
  };
}
const commonFlags = ["--offline", "--model", "openai/gpt-4o-mini", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates"];
const noToolsFlags = [...commonFlags, "--no-tools"];
const readToolFlags = [...commonFlags, "--tools", "read"];
const ID_RESP_A = "openai/responses/route-resp-a";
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

function createRpcSession({ sessionId, env, flags = noToolsFlags, label }) {
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...flags, "--extension", vaultExtensionPath, "--session-id", sessionId], {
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
  async function setModel(modelId, provider = "gateway") {
    const response = await request({ type: "set_model", provider, modelId });
    assert.equal(response.success, true, `${label}: set_model failed: ${redact(JSON.stringify(response))}`);
    return response;
  }
  function statusTexts() {
    return records.filter((record) => record.type === "extension_ui_request" && record.method === "setStatus")
      .map((record) => record.statusText).filter((text) => text !== undefined);
  }
  function notifications() {
    return records.filter((record) => record.type === "extension_ui_request" && record.method === "notify")
      .map((record) => record.message);
  }
  function assistantEnds(fromIndex = 0) {
    return records.slice(fromIndex).filter((record) => record.type === "message_end" && record.message?.role === "assistant")
      .map((record) => record.message);
  }
  function closeArtifacts() {
    assertNoSecrets(stdoutText, `${label} RPC stdout`);
    assertNoSecrets(stderrText, `${label} RPC stderr`);
    assertNoSecrets(JSON.stringify(records), `${label} RPC records`);
    transcripts.push({ label, stdout: stdoutText, stderr: stderrText });
    return { stdoutText, stderrText, records };
  }
  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3_000);
      await exited;
      clearTimeout(killTimer);
    }
    return closeArtifacts();
  }
  async function killNow() {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    return closeArtifacts();
  }
  async function disconnect() {
    child.stdin.end();
    const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 5_000);
    const result = await exited;
    clearTimeout(killTimer);
    closeArtifacts();
    return result;
  }
  return { request, prompt, promptAndSettle, refreshCatalog, setModel, waitFor, close, killNow, disconnect, records, child, statusTexts, notifications, assistantEnds, stderrText: () => stderrText };
}

function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sequenced(entries) {
  return entries.map(([sequence, data]) => frames([["", { sequence_number: sequence, ...data }]]));
}
function textEntries({ id, text, usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }) {
  return [
    [1, { type: "response.created", response: { id } }],
    [2, { type: "response.output_item.added", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", content: [] } }],
    [3, { type: "response.output_text.delta", output_index: 0, delta: text }],
    [4, { type: "response.output_item.done", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", content: [{ type: "output_text", text }] } }],
    [5, { type: "response.completed", response: { id, status: "completed", output: [], usage } }],
  ];
}
function recoveryEventsFrom(entries, responseId) {
  const texts = sequenced(entries);
  return entries.map(([sequence, data], index) => {
    const item = data?.item;
    const toolCallIds = item && item.type === "function_call" && typeof item.call_id === "string" ? [item.call_id] : [];
    return {
      sequence,
      eventId: `${responseId}:${sequence}`,
      eventType: data.type,
      cursor: String(sequence),
      toolCallIds,
      confirmed: true,
      frame: texts[index],
    };
  });
}
function toolCallEntries({ id, callId = "call_race_1", itemId = "fc_race_1", path: pathArg = "notes.txt" }) {
  return [
    [1, { type: "response.created", response: { id } }],
    [2, { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: itemId, call_id: callId, name: "read", arguments: "" } }],
    [3, { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: itemId, call_id: callId, name: "read", arguments: JSON.stringify({ path: pathArg }) } }],
    [4, { type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }],
  ];
}
const claimsDir = path.join(agentDir, "gateway-recovery-claims");
function latestPendingCheckpoint(sessionId) {
  const latest = new Map();
  for (const entry of recoveryEntries(sessionId)) {
    latest.delete(entry.stepId);
    latest.set(entry.stepId, entry);
  }
  const pending = [...latest.values()].filter((entry) => entry.state === "pending" || entry.state === "cancel_pending");
  return pending.at(-1);
}
function claimKeyFor(checkpoint, sessionId) {
  return gatewayRecoveryClaimKey({
    origin,
    account: checkpoint.account,
    sessionId,
    stepId: checkpoint.stepId,
    logicalId: checkpoint.logicalId,
    idempotencyKey: checkpoint.idempotencyKey,
  });
}
function writeClaimRecord(key, { pid, host = os.hostname(), token, createdAt = Date.now() - 3_600_000, legacyExpiresAt, state = "claimed", checkpoint, sessionId }) {
  fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
  const record = {
    version: 1,
    key,
    stepId: checkpoint.stepId,
    ...(checkpoint.logicalId ? { logicalId: checkpoint.logicalId } : {}),
    idempotencyKey: checkpoint.idempotencyKey,
    sessionId,
    owner: { pid, host, token },
    state,
    createdAt,
    ...(legacyExpiresAt !== undefined ? { expiresAt: legacyExpiresAt } : {}),
  };
  fs.writeFileSync(path.join(claimsDir, `${key}.claim`), JSON.stringify(record), { mode: 0o600 });
  return record;
}
function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function messageText(message) {
  if (!message || typeof message.content === "string") return message?.content ?? "";
  return (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("");
}
function assertNonRetryableGatewayMessage(message, label) {
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(message.errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${message.errorMessage}`);
  }
  assert.equal(isRetryableAssistantError(message), false, `${label}: PI classifier accepted retry: ${message.errorMessage}`);
  assert.equal(/billing/i.test(message.errorMessage), true, `${label}: missing billing marker: ${message.errorMessage}`);
  assert.match(message.errorMessage, /no automatic retry/i, `${label}: missing no automatic retry marker`);
}
function sessionFileFor(sessionId) {
  const dir = path.join(agentDir, "sessions");
  for (const project of fs.readdirSync(dir)) {
    for (const file of fs.readdirSync(path.join(dir, project))) {
      if (file.endsWith(`_${sessionId}.jsonl`)) return path.join(dir, project, file);
    }
  }
  throw new Error(`Session file for ${sessionId} was not found.`);
}
function sessionEntries(sessionId) {
  return fs.readFileSync(sessionFileFor(sessionId), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function recoveryEntries(sessionId) {
  return sessionEntries(sessionId).filter((entry) => entry.type === "custom" && entry.customType === "gateway-recovery").map((entry) => entry.data);
}
function messageEntries(sessionId) {
  return sessionEntries(sessionId).filter((entry) => entry.type === "message").map((entry) => entry.message);
}
async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
function hangingStream(firstFrame, headers) {
  const gate = createGate();
  const response = new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(firstFrame));
      await gate.promise;
      try { controller.close(); } catch { /* closed across the kill */ }
    },
    cancel() { gate.release(); },
  }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
  return { response, gate };
}

console.log("gateway recovery real PI: kill after tool and reopen the same session");
{
  const sessionId = "rec-reopen-tool";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_resume", text: "Resposta retomada" });
  const entryTexts = sequenced(entries);
  let secondPost;
  const secondPostSeen = new Promise((resolve) => { secondPost = resolve; });
  simulator.setInference((call) => {
    const input = Array.isArray(call.body?.input) ? call.body.input : [];
    const hasToolOutput = input.some((item) => item?.type === "function_call_output");
    if (!hasToolOutput) {
      return sseResponse(frames([
        ["", { type: "response.created", response: { id: "resp_tool" } }],
        ["", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_pi_1", call_id: "call_pi_1", name: "read", arguments: "" } }],
        ["", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_pi_1", call_id: "call_pi_1", name: "read", arguments: "{\"path\":\"notes.txt\"}" } }],
        ["", { type: "response.completed", response: { id: "resp_tool", status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }],
      ]), { "x-request-id": "req-tool-step" });
    }
    simulator.recovery.put({
      id: "req-reopen-tool",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "uncertain", retry: 1, maxRetries: 3, resumeSupported: true },
      ],
      events: recoveryEventsFrom(entries, "resp_resume"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-reopen-tool" });
    secondPost();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-p1-tool" });
  await p1.refreshCatalog();
  await p1.setModel(ID_RESP_A);
  const promptStart = p1.records.length;
  const promptResponse = await p1.request({ type: "prompt", message: "leia notes.txt" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  const toolEnd = await p1.waitFor((record) => record.type === "tool_execution_end" && record.toolName === "read", { fromIndex: promptStart, timeoutMs: 20_000, label: "read tool execution" });
  assert.equal(toolEnd.record.isError, false);
  assert.equal(JSON.stringify(toolEnd.record.result).includes("TOOL-RESULT-BODY-123"), true);
  await secondPostSeen;
  await waitUntil(() => recoveryEntries(sessionId).some((entry) => entry.state === "pending" && entry.logicalId === "req-reopen-tool"), 5_000, "pending checkpoint with logical ID");
  await p1.killNow();
  assert.equal(messageEntries(sessionId).filter((message) => message.role === "toolResult").length, 1, "tool result was not persisted once before the kill");
  const p2 = createRpcSession({ sessionId, env: piEnv(), label: "recovery-p2-tool" });
  try {
    const recovered = await p2.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant", { timeoutMs: 30_000, label: "recovered assistant message" });
    await p2.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "recovered turn settle" });
    const message = recovered.record.message;
    assert.equal(message.stopReason, "stop", `recovered message failed: ${message.errorMessage}`);
    assert.equal(messageText(message), "Resposta retomada");
    assert.equal(p2.assistantEnds().length, 1, "reopen produced more than one assistant message");
    assert.equal(p2.records.filter((record) => record.type === "tool_execution_start").length, 0, "reopen executed a tool again");
    assert.equal(p2.statusTexts().includes("Retomando 1/3"), true, `reopen did not show the coordinated recovery stage: ${JSON.stringify(p2.statusTexts())}`);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 2, "reopen issued a new generation POST");
    const calls = simulator.recovery.calls().slice(callMark);
    assert.equal(calls.some((call) => call.method === "GET" && call.path === "/v1/requests/req-reopen-tool"), true);
    assert.equal(calls.some((call) => call.method === "GET" && call.path === "/v1/jobs/req-reopen-tool"), true);
    assert.equal(calls.some((call) => call.method === "GET" && call.path === "/v1/jobs/req-reopen-tool/events?after=0"), true);
    await p2.close();
    const messages = messageEntries(sessionId);
    assert.equal(messages.filter((entry) => entry.role === "toolResult").length, 1, "recovery duplicated the tool result");
    const assistantTexts = messages.filter((entry) => entry.role === "assistant").map(messageText);
    assert.equal(assistantTexts.filter((text) => text === "Resposta retomada").length, 1, "recovered answer was persisted more than once");
    const raw = fs.readFileSync(sessionFileFor(sessionId), "utf8");
    assert.equal(raw.split("Resposta retomada").length - 1, 1, "recovered text appears an unexpected number of times in the session");
    assertNoSecrets(raw, "recovered session file");
    const recoveryState = recoveryEntries(sessionId);
    assert.equal(recoveryState.at(-1).state, "completed");
    assert.equal(recoveryState.at(-1).logicalId, "req-reopen-tool");
    console.log("  kill after tool and reopen recovered without repetition");
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: lost request ID before headers recovers by Idempotency-Key");
{
  const sessionId = "rec-reopen-noid";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_noid", text: "Recuperado sem ID" });
  let seenKey;
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    seenKey = call.idempotencyKey;
    simulator.recovery.put({
      id: "req-reopen-noid",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [{ status: "uncertain", retry: 0, maxRetries: 3, resumeSupported: true }],
      events: recoveryEventsFrom(entries, "resp_noid"),
    });
    postSeen();
    return new Promise(() => {});
  });
  const p1 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_INFERENCE_TIMEOUT_MS: "30000" }), label: "recovery-p1-noid" });
  await p1.refreshCatalog();
  await p1.setModel(ID_RESP_A);
  const promptResponse = await p1.request({ type: "prompt", message: "sem cabecalhos" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => recoveryEntries(sessionId).some((entry) => entry.state === "pending" && !entry.logicalId), 5_000, "pending checkpoint without a logical ID");
  await p1.killNow();
  const p2 = createRpcSession({ sessionId, env: piEnv(), label: "recovery-p2-noid" });
  try {
    const recovered = await p2.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant", { timeoutMs: 30_000, label: "by-key recovered message" });
    await p2.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "by-key recovered settle" });
    assert.equal(recovered.record.message.stopReason, "stop", `recovered message failed: ${recovered.record.message.errorMessage}`);
    assert.equal(messageText(recovered.record.message), "Recuperado sem ID");
    const calls = simulator.recovery.calls().slice(callMark);
    const byKey = calls.find((call) => call.method === "GET" && call.path === "/v1/requests/by-key");
    assert.ok(byKey, "reopen did not recover by Idempotency-Key");
    assert.equal(byKey.idempotencyKey, seenKey);
    assert.equal(byKey.authorization, `Bearer ${TOKEN_A}`);
    assert.equal(calls.some((call) => call.path === "/v1/jobs/req-reopen-noid/events?after=0"), true);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "reopen issued a new generation POST");
    assert.equal(recoveryEntries(sessionId).at(-1).state, "completed");
    assert.equal(recoveryEntries(sessionId).at(-1).logicalId, "req-reopen-noid");
    await p2.close();
    console.log("  lost ID recovered by Idempotency-Key");
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: one initial generation and up to three coordinated recoveries");
{
  const sessionId = "rec-retry";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_retry_pi", text: "nao" });
  const entryTexts = sequenced(entries);
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-retry-pi",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 2, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 3, maxRetries: 3, resumeSupported: true },
        { status: "failed", retry: 3, maxRetries: 3, resumeSupported: false },
      ],
      events: [],
    });
    return sseResponse(entryTexts[0], { "x-request-id": "req-retry-pi" });
  });
  const rpc = createRpcSession({ sessionId, env: piEnv(), label: "recovery-retry" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const { start } = await rpc.promptAndSettle("orcamento");
    const slice = rpc.records.slice(start);
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "PI auto-retried the failed generation");
    const ends = rpc.assistantEnds(start);
    assert.equal(ends.length, 1, "expected one terminal assistant message");
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.deepEqual(message.content, []);
    assertNonRetryableGatewayMessage(message, "retry budget");
    assert.match(message.errorMessage, /recovery_blocked/);
    assert.match(message.errorMessage, /resume_supported=false/);
    assert.match(message.errorMessage, /Known history was preserved/);
    assert.match(message.errorMessage, /continue manually/);
    assert.match(message.errorMessage, /Request ID: req-retry-pi/);
    assert.match(message.errorMessage, /Idempotency-Key: pi-[a-f0-9]{40}/);
    assert.equal(message.errorMessage.includes("Retomando"), false, "recovery stage leaked into the conversation");
    const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(diagnostic.code, "recovery_blocked");
    assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
    assert.equal(diagnostic.recovery.retryable, false);
    assert.equal(diagnostic.logicalId, "req-retry-pi");
    const statusTexts = rpc.statusTexts();
    for (const stage of ["Retomando 1/3", "Retomando 2/3", "Retomando 3/3"]) {
      assert.equal(statusTexts.includes(stage), true, `missing recovery stage ${stage}: ${JSON.stringify(statusTexts)}`);
      assert.equal(messageText(message).includes(stage), false);
    }
    assert.equal(statusTexts.includes("Retomando 4/3"), false);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "client issued a fifth generation call");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "client issued another generation after the retry window");
    assert.equal(rpc.assistantEnds(start).length, 1);
    const statusCalls = simulator.recovery.calls().slice(callMark).filter((call) => call.path === "/v1/requests/req-retry-pi");
    assert.equal(statusCalls.length >= 4, true, "server coordination was not observed");
    assert.equal(recoveryEntries(sessionId).at(-1).state, "failed");
    await rpc.close();
    console.log("  single generation with server-coordinated recoveries ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: absent safe replay preserves history and explains uncertainty");
{
  const sessionId = "rec-noreplay";
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_noreplay_pi", text: "nunca" });
  const entryTexts = sequenced(entries);
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-noreplay-pi",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [{ status: "uncertain", retry: 0, maxRetries: 3, resumeSupported: true }],
      eventsMode: "uncertain",
      events: recoveryEventsFrom(entries.slice(0, 2), "resp_noreplay_pi"),
    });
    return sseResponse(entryTexts[0] + entryTexts[1], { "x-request-id": "req-noreplay-pi" });
  });
  const rpc = createRpcSession({ sessionId, env: piEnv(), label: "recovery-noreplay" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const { start } = await rpc.promptAndSettle("sem-replay");
    const slice = rpc.records.slice(start);
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "PI auto-retried without safe replay");
    const ends = rpc.assistantEnds(start);
    assert.equal(ends.length, 1);
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.deepEqual(message.content, [], "a failed stream fabricated content");
    assertNonRetryableGatewayMessage(message, "absent safe replay");
    assert.match(message.errorMessage, /recovery_blocked/);
    assert.match(message.errorMessage, /safe replay is not available/);
    assert.match(message.errorMessage, /Known history was preserved/);
    assert.match(message.errorMessage, /Request ID: req-noreplay-pi/);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1);
    await rpc.close();
    const raw = fs.readFileSync(sessionFileFor(sessionId), "utf8");
    assert.equal(raw.includes("nunca"), false, "unavailable replay fabricated model content in the session");
    console.log("  absent safe replay ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

function pendingCheckpoint({ stepId, idempotencyKey, sessionId, branchLeafId, account = accountA, credentialRef = gatewayRecoveryCredentialRef(TOKEN_A) }) {
  return {
    version: 1,
    stepId,
    idempotencyKey,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin,
    account,
    credentialRef,
    sessionId,
    branchLeafId,
    state: "pending",
    updatedAt: Date.now(),
  };
}
function writeSessionLines(sessionId, lines) {
  fs.writeFileSync(sessionFileFor(sessionId), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}
function sessionHeader(sessionId) {
  return { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox };
}
function userLine(id, parentId, content) {
  return {
    type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content, timestamp: 1_767_225_601_000 },
  };
}
function customLine(id, parentId, data) {
  return { type: "custom", id, parentId, timestamp: "2026-01-01T00:00:02.000Z", customType: "gateway-recovery", data };
}

console.log("gateway recovery real PI: branch, person and credential changes never recover foreign content");
{
  const branchSession = "rec-branch";
  const branchKey = `pi-${"1".repeat(40)}`;
  writeSessionLines(branchSession, [
    sessionHeader(branchSession),
    userLine("msg-u1", null, "branch-A-marker"),
    customLine("cp-1", "msg-u1", pendingCheckpoint({ stepId: "step-branch", idempotencyKey: branchKey, sessionId: branchSession, branchLeafId: "msg-u1" })),
    userLine("msg-u2", null, "branch-B-marker"),
  ]);
  simulator.recovery.put({
    id: "req-branch-A",
    idempotencyKey: branchKey,
    credential: TOKEN_A,
    status: "succeeded",
    resumeSupported: true,
    events: recoveryEventsFrom(textEntries({ id: "resp_branch", text: "CONTEUDO-RAMO-A" }), "resp_branch"),
  });
  const branchMark = simulator.recovery.calls().length;
  const branchRpc = createRpcSession({ sessionId: branchSession, env: piEnv(), label: "recovery-branch" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const state = await branchRpc.request({ type: "get_state" });
    assert.equal(state.success, true);
    assert.equal(simulator.recovery.calls().slice(branchMark).length, 0, "inactive branch triggered a recovery lookup");
    assert.equal(branchRpc.assistantEnds().length, 0, "inactive branch produced an assistant message");
    await branchRpc.close();
    const raw = fs.readFileSync(sessionFileFor(branchSession), "utf8");
    assert.equal(raw.includes("CONTEUDO-RAMO-A"), false, "content from the inactive branch reappeared");
    assert.equal(raw.includes("branch-B-marker"), true);
  } catch (error) {
    await branchRpc.close().catch(() => undefined);
    throw error;
  }

  const personSession = "rec-person";
  const personKey = `pi-${"2".repeat(40)}`;
  writeSessionLines(personSession, [
    sessionHeader(personSession),
    userLine("msg-p1", null, "person-a-marker"),
    customLine("cp-person", "msg-p1", pendingCheckpoint({ stepId: "step-person", idempotencyKey: personKey, sessionId: personSession, branchLeafId: "msg-p1" })),
  ]);
  simulator.recovery.put({
    id: "req-person-A",
    idempotencyKey: personKey,
    credential: TOKEN_A,
    status: "succeeded",
    resumeSupported: true,
    events: recoveryEventsFrom(textEntries({ id: "resp_person", text: "CONTEUDO-PESSOA-A" }), "resp_person"),
  });
  const personMark = simulator.recovery.calls().length;
  const personRpc = createRpcSession({ sessionId: personSession, env: piEnv({ PI_GATEWAY_TEST_VAULT_FILE: vaultPerson }), label: "recovery-person" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const state = await personRpc.request({ type: "get_state" });
    assert.equal(state.success, true);
    assert.equal(simulator.recovery.calls().slice(personMark).length, 0, "another person triggered a recovery lookup");
    assert.equal(personRpc.assistantEnds().length, 0, "another person received a recovered assistant message");
    await personRpc.close();
    const raw = fs.readFileSync(sessionFileFor(personSession), "utf8");
    assert.equal(raw.includes("CONTEUDO-PESSOA-A"), false, "content from another person reappeared");
    assertNoSecrets(raw, "person session file");
  } catch (error) {
    await personRpc.close().catch(() => undefined);
    throw error;
  }

  const credentialSession = "rec-credential";
  const credentialKey = `pi-${"3".repeat(40)}`;
  writeSessionLines(credentialSession, [
    sessionHeader(credentialSession),
    userLine("msg-c1", null, "credential-marker"),
    customLine("cp-cred", "msg-c1", pendingCheckpoint({ stepId: "step-credential", idempotencyKey: credentialKey, sessionId: credentialSession, branchLeafId: "msg-c1" })),
  ]);
  simulator.recovery.put({
    id: "req-cred-A",
    idempotencyKey: credentialKey,
    credential: TOKEN_A,
    status: "succeeded",
    resumeSupported: true,
    events: recoveryEventsFrom(textEntries({ id: "resp_cred", text: "CONTEUDO-CRED-A" }), "resp_cred"),
  });
  const credentialMark = simulator.recovery.calls().length;
  const credentialRpc = createRpcSession({ sessionId: credentialSession, env: piEnv({ PI_GATEWAY_TEST_VAULT_FILE: vaultCredential }), label: "recovery-credential" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const state = await credentialRpc.request({ type: "get_state" });
    assert.equal(state.success, true);
    assert.equal(simulator.recovery.calls().slice(credentialMark).length, 0, "a replaced credential triggered a recovery lookup");
    assert.equal(credentialRpc.assistantEnds().length, 0, "a replaced credential received a recovered assistant message");
    await credentialRpc.close();
    const raw = fs.readFileSync(sessionFileFor(credentialSession), "utf8");
    assert.equal(raw.includes("CONTEUDO-CRED-A"), false, "content tied to the previous credential reappeared");
    assertNoSecrets(raw, "credential session file");
  } catch (error) {
    await credentialRpc.close().catch(() => undefined);
    throw error;
  }
  console.log("  branch, person and credential changes isolated");
}

console.log("gateway recovery real PI: abort while waiting requests job cancellation and reports pending");
{
  const sessionId = "rec-abort";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_abort_pi", text: "nao" });
  const entryTexts = sequenced(entries);
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-abort-pi",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 2, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 3, maxRetries: 3, resumeSupported: true },
      ],
      cancelMode: "pending",
      events: [],
    });
    return sseResponse(entryTexts[0], { "x-request-id": "req-abort-pi" });
  });
  const rpc = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "700" }), label: "recovery-abort" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const start = rpc.records.length;
    const promptResponse = await rpc.request({ type: "prompt", message: "espera" });
    assert.equal(promptResponse.success, true, "prompt was rejected");
    await rpc.waitFor((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusText === "Retomando 1/3", {
      fromIndex: start, timeoutMs: 15_000, label: "retomando stage",
    });
    const abortResponse = await rpc.request({ type: "abort" }, 20_000);
    assert.equal(abortResponse.success, true, "abort was rejected");
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 20_000, label: "aborted settle" });
    await waitUntil(() => simulator.recovery.calls().slice(callMark).some((call) => call.method === "POST" && call.path === "/v1/jobs/req-abort-pi/cancel"), 5_000, "job cancellation request");
    await waitUntil(() => rpc.notifications().some((message) => /cancellation pending/i.test(message)), 5_000, "pending cancellation notice");
    const slice = rpc.records.slice(start);
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "abort triggered an auto retry");
    const ends = rpc.assistantEnds(start);
    assert.equal(ends.length, 1, "expected one aborted assistant message");
    assert.equal(ends[0].stopReason, "aborted");
    const cancelCall = simulator.recovery.calls().slice(callMark).find((call) => call.method === "POST" && call.path === "/v1/jobs/req-abort-pi/cancel");
    assert.equal(cancelCall.authorization, `Bearer ${TOKEN_A}`);
    assert.match(cancelCall.body, /Explicit cancellation from PI/);
    assert.equal(simulator.recovery.get("req-abort-pi").status, "cancel_pending");
    assert.equal(rpc.notifications().some((message) => /cancellation pending/i.test(message) && message.includes("req-abort-pi")), true);
    assert.equal(rpc.statusTexts().includes("Cancelamento pendente"), true);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "abort issued a redundant generation");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "abort retried after settling");
    await rpc.close();
    assert.equal(recoveryEntries(sessionId).at(-1).state, "cancel_pending", "pending cancellation was not persisted as cancel_pending");
    console.log("  abort while waiting ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: concurrent completion stays consistent during cancellation");
{
  const sessionId = "rec-concurrent";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_conc_pi", text: "nao" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-conc-pi",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "succeeded",
      resumeSupported: true,
      cancelMode: "not-cancellable",
      events: [],
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-conc-pi" });
    postSeen();
    return hanging.response;
  });
  const rpc = createRpcSession({ sessionId, env: piEnv(), label: "recovery-concurrent" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const start = rpc.records.length;
    const promptResponse = await rpc.request({ type: "prompt", message: "concorrente" });
    assert.equal(promptResponse.success, true, "prompt was rejected");
    await postSeenPromise;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rpc.request({ type: "abort" }, 20_000);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 20_000, label: "concurrent settle" });
    await waitUntil(() => rpc.notifications().some((message) => /could not be cancelled/i.test(message)), 5_000, "not-cancellable notice");
    const notice = rpc.notifications().find((message) => /could not be cancelled/i.test(message));
    assert.match(notice, /succeeded/);
    assert.equal(notice.includes("req-conc-pi"), true);
    const ends = rpc.assistantEnds(start);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].stopReason, "aborted");
    assert.equal(simulator.recovery.get("req-conc-pi").status, "succeeded", "simulator job state diverged from the completion");
    assert.equal(simulator.recovery.calls().slice(callMark).some((call) => call.method === "POST" && call.path === "/v1/jobs/req-conc-pi/cancel"), true);
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1);
    await rpc.close();
    console.log("  concurrent completion ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: closing the RPC connection does not cancel the job");
{
  const sessionId = "rec-close";
  const callMark = simulator.recovery.calls().length;
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_close_pi", text: "nao" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-close-pi",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "running",
      resumeSupported: true,
      events: [],
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-close-pi" });
    postSeen();
    return hanging.response;
  });
  const rpc = createRpcSession({ sessionId, env: piEnv(), label: "recovery-close" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const promptResponse = await rpc.request({ type: "prompt", message: "fechar" });
    assert.equal(promptResponse.success, true, "prompt was rejected");
    await postSeenPromise;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rpc.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const calls = simulator.recovery.calls().slice(callMark);
    assert.equal(calls.some((call) => call.method === "POST" && call.path.includes("/cancel")), false, "closing the RPC connection cancelled the job");
    assert.equal(calls.some((call) => call.method === "GET" && call.path.includes("/v1/jobs/req-close-pi/events")), false);
    assert.equal(simulator.recovery.get("req-close-pi").status, "running", "closing the RPC connection changed the job state");
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1);
    console.log("  RPC disconnect left the job running");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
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
async function runTui({ sessionId, env, steps, label, flags = noToolsFlags }) {
  const transcriptPath = path.join(sandbox, `recovery-tui-${label}.log`);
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

console.log("gateway recovery real PI: TUI reopens the interrupted session and renders the recovered answer");
{
  const sessionId = "rec-tui";
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_tui_recover", text: "Resposta retomada na TUI" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-tui-recover",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "uncertain", retry: 1, maxRetries: 3, resumeSupported: true },
      ],
      events: recoveryEventsFrom(entries, "resp_tui_recover"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-tui-recover" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), label: "recovery-tui-p1" });
  await p1.refreshCatalog();
  await p1.setModel(ID_RESP_A);
  const promptResponse = await p1.request({ type: "prompt", message: "reabrir na tui" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => recoveryEntries(sessionId).some((entry) => entry.state === "pending" && entry.logicalId === "req-tui-recover"), 5_000, "pending checkpoint for TUI reopen");
  await p1.killNow();
  const tui = await runTui({
    sessionId,
    env: piEnv(),
    label: "recovery-tui",
    steps: startupSteps([
      { waitFor: "Resposta retomada na TUI", timeoutMs: 30_000 },
      { sleepMs: 300 },
    ]),
  });
  assert.equal(tui.transcript.includes("Resposta retomada na TUI"), true, "TUI did not render the recovered answer");
  assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "TUI reopen issued a new generation POST");
  console.log("  TUI reopen rendered the recovered answer");
}

async function primeRpc(rpc) {
  await rpc.refreshCatalog();
  await rpc.setModel(ID_RESP_A);
}

console.log("gateway recovery real PI: two processes reopening the same step run the tool at most once");
async function runConcurrentReopenRace(sessionId, tag) {

  const postMark = simulator.inferenceRequests().length;
  const entries = toolCallEntries({ id: `resp_${tag}_tool`, callId: `call_${tag}_1`, itemId: `fc_${tag}_1` });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    const input = Array.isArray(call.body?.input) ? call.body.input : [];
    const hasToolOutput = input.some((item) => item?.type === "function_call_output");
    if (hasToolOutput) {
      return sseResponse(sequenced(textEntries({ id: `resp_${tag}_done`, text: "Ferramenta executada uma vez" })).join(""), { "x-request-id": `req-${tag}-step2` });
    }
    simulator.recovery.put({
      id: `req-${tag}`,
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "uncertain",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      events: recoveryEventsFrom(entries, `resp_${tag}_tool`),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": `req-${tag}` });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: `recovery-race-${tag}-p1` });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "leia notes.txt sob concorrencia" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => recoveryEntries(sessionId).some((entry) => entry.state === "pending" && entry.logicalId === `req-${tag}`), 5_000, "pending checkpoint for the race");
  await p1.killNow();
  const p2 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: `recovery-race-${tag}-p2` });
  const p3 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: `recovery-race-${tag}-p3` });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const answered = [p2, p3].filter((rpc) => rpc.assistantEnds().some((message) => messageText(message) === "Ferramenta executada uma vez")).length;
      const toolStarts = [p2, p3].reduce((sum, rpc) => sum + rpc.records.filter((record) => record.type === "tool_execution_start" && record.toolName === "read").length, 0);
      if ((answered >= 1 && toolStarts >= 1) || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const toolStarts = [p2, p3].reduce((sum, rpc) => sum + rpc.records.filter((record) => record.type === "tool_execution_start" && record.toolName === "read").length, 0);
    const toolFinishes = [p2, p3].reduce((sum, rpc) => sum + rpc.records.filter((record) => record.type === "tool_execution_end" && record.toolName === "read").length, 0);
    assert.equal(toolStarts, 1, `the replayed tool started ${toolStarts} times across concurrent PI processes`);
    assert.equal(toolFinishes, 1, `the replayed tool finished ${toolFinishes} times across concurrent PI processes`);
    const winners = [p2, p3].filter((rpc) => rpc.assistantEnds().some((message) => messageText(message) === "Ferramenta executada uma vez"));
    assert.equal(winners.length, 1, "more than one process delivered the recovered answer");
    const loser = winners[0] === p2 ? p3 : p2;
    assert.equal(loser.records.filter((record) => record.type === "tool_execution_start").length, 0, "the losing process executed a tool");
    assert.equal(loser.assistantEnds().length, 0, "the losing process produced an assistant message");
    await p2.close();
    await p3.close();
    assert.equal(messageEntries(sessionId).filter((message) => message.role === "toolResult").length, 1, "the session persisted more than one tool result");
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 2, "expected the original hanging POST plus one continuation POST");
    console.log("  concurrent reopen executed the tool once");
  } catch (error) {
    await p2.close().catch(() => undefined);
    await p3.close().catch(() => undefined);
    throw error;
  }

}
await runConcurrentReopenRace("rec-tool-race", "race1");
await runConcurrentReopenRace("rec-tool-race-2", "race2");

console.log("gateway recovery real PI: a held replay claim fails closed without executing the tool");
{
  const sessionId = "rec-claim-held";
  const postMark = simulator.inferenceRequests().length;
  const entries = toolCallEntries({ id: "resp_held_tool", callId: "call_held_1", itemId: "fc_held_1" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    const input = Array.isArray(call.body?.input) ? call.body.input : [];
    const hasToolOutput = input.some((item) => item?.type === "function_call_output");
    if (hasToolOutput) {
      return sseResponse(sequenced(textEntries({ id: "resp_held_done", text: "Texto apos reivindicacao liberada" })).join(""), { "x-request-id": "req-held-step2" });
    }
    simulator.recovery.put({
      id: "req-claim-held",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "uncertain",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      events: recoveryEventsFrom(entries, "resp_held_tool"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-claim-held" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-held-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "reivindicacao ocupada" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => {
    const checkpoint = latestPendingCheckpoint(sessionId);
    return checkpoint && checkpoint.logicalId === "req-claim-held";
  }, 5_000, "pending checkpoint for the held claim");
  await p1.killNow();
  const checkpoint = latestPendingCheckpoint(sessionId);
  const key = claimKeyFor(checkpoint, sessionId);
  const external = acquireRecoveryClaim({
    directory: claimsDir,
    key,
    stepId: checkpoint.stepId,
    logicalId: checkpoint.logicalId,
    idempotencyKey: checkpoint.idempotencyKey,
    sessionId,
  });
  assert.equal(external.acquired, true, "the test could not hold the replay claim");
  const p2 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-held-p2" });
  try {
    await p2.waitFor((record) => record.type === "extension_ui_request" && record.method === "notify" && /could not be guaranteed|already claimed the replay/i.test(record.message ?? ""), {
      timeoutMs: 25_000, label: "fail-closed replay notice",
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(p2.records.filter((record) => record.type === "tool_execution_start").length, 0, "a held claim still executed a tool");
    assert.equal(p2.assistantEnds().length, 0, "a held claim still produced an assistant message");
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "a held claim still issued a generation");
    const notice = p2.notifications().find((message) => /could not be guaranteed|already claimed the replay/i.test(message));
    assert.match(notice, /Idempotency-Key: pi-/);
    assert.match(notice, /Request ID: req-claim-held/);
    const stillPending = latestPendingCheckpoint(sessionId);
    assert.equal(stillPending?.stepId, checkpoint.stepId, "a held replay claim closed the checkpoint");
    assert.equal(stillPending?.state, "pending");
    await p2.close();
    releaseRecoveryClaim(external.handle);
    const p3 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-held-p3" });
    try {
      await p3.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant" && record.message?.stopReason === "stop", {
        timeoutMs: 30_000, label: "recovered after the claim was released",
      });
      await p3.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "settle after the claim was released" });
      assert.equal(p3.records.filter((record) => record.type === "tool_execution_end" && record.toolName === "read").length, 1);
      await p3.close();
      assert.equal(latestPendingCheckpoint(sessionId), undefined, "the released claim did not complete the checkpoint");
      assert.equal(recoveryEntries(sessionId).at(-1).state, "completed");
      console.log("  held claim failed closed and a released claim recovered");
    } catch (error) {
      await p3.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: a dead owner replay claim is taken over safely");
{
  const sessionId = "rec-claim-stale";
  const entries = toolCallEntries({ id: "resp_stale_tool", callId: "call_stale_1", itemId: "fc_stale_1" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    const input = Array.isArray(call.body?.input) ? call.body.input : [];
    const hasToolOutput = input.some((item) => item?.type === "function_call_output");
    if (hasToolOutput) {
      return sseResponse(sequenced(textEntries({ id: "resp_stale_done", text: "Executou depois da reivindicacao expirada" })).join(""), { "x-request-id": "req-stale-step2" });
    }
    simulator.recovery.put({
      id: "req-claim-stale",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "uncertain",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      events: recoveryEventsFrom(entries, "resp_stale_tool"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-claim-stale" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-stale-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "reivindicacao expirada" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => {
    const checkpoint = latestPendingCheckpoint(sessionId);
    return checkpoint && checkpoint.logicalId === "req-claim-stale";
  }, 5_000, "pending checkpoint for the stale claim");
  await p1.killNow();
  const checkpoint = latestPendingCheckpoint(sessionId);
  const key = claimKeyFor(checkpoint, sessionId);
  writeClaimRecord(key, {
    pid: 999_999,
    token: "dead-owner",
    createdAt: Date.now() - 86_400_000,
    legacyExpiresAt: Date.now() - 86_000_000,
    checkpoint,
    sessionId,
  });
  const p2 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-stale-p2" });
  try {
    const recovered = await p2.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant" && record.message?.stopReason === "stop", {
      timeoutMs: 30_000, label: "recovered after stale claim takeover",
    });
    await p2.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "settle after stale claim takeover" });
    assert.equal(messageText(recovered.record.message), "Executou depois da reivindicacao expirada");
    assert.equal(p2.records.filter((record) => record.type === "tool_execution_end" && record.toolName === "read").length, 1);
    await p2.close();
    assert.equal(latestPendingCheckpoint(sessionId), undefined, "the taken-over claim did not complete the checkpoint");
    assert.equal(recoveryEntries(sessionId).at(-1).state, "completed");
    assert.equal(readRecoveryClaim(claimsDir, key)?.state, "settled", "the taken-over claim was not settled");
    console.log("  stale claim takeover ok");
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: pending cancellation persists through reopen and resolves to a confirmed terminal state");
{
  const sessionId = "rec-cancel-reopen";
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_cancel_reopen", text: "nao" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-cancel-reopen",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "running",
      resumeSupported: true,
      cancelMode: "pending",
      events: [],
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-cancel-reopen" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "300" }), label: "recovery-cancel-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "cancelar pendente" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await p1.request({ type: "abort" }, 20_000);
  await p1.waitFor((record) => record.type === "agent_settled", { timeoutMs: 20_000, label: "abort settle" });
  await waitUntil(() => p1.notifications().some((message) => /cancellation pending/i.test(message)), 5_000, "pending cancellation notice");
  await p1.close();
  assert.equal(recoveryEntries(sessionId).at(-1).state, "cancel_pending", "pending cancellation was not persisted");
  const p2 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "300" }), label: "recovery-cancel-p2" });
  try {
    await p2.waitFor((record) => record.type === "extension_ui_request" && record.method === "notify" && /cancellation is pending/i.test(record.message ?? ""), {
      timeoutMs: 25_000, label: "reopen pending cancellation notice",
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(p2.assistantEnds().length, 0, "a pending cancellation produced an assistant message on reopen");
    assert.equal(recoveryEntries(sessionId).at(-1).state, "cancel_pending", "reopen closed a pending cancellation");
    await p2.close();
    simulator.recovery.patch("req-cancel-reopen", { status: "cancelled" });
    const p3 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "300" }), label: "recovery-cancel-p3" });
    try {
      await p3.waitFor((record) => record.type === "extension_ui_request" && record.method === "notify" && /terminal status cancelled/i.test(record.message ?? ""), {
        timeoutMs: 25_000, label: "confirmed cancellation notice",
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(p3.assistantEnds().length, 0);
      assert.equal(recoveryEntries(sessionId).at(-1).state, "aborted", "confirmed cancellation did not close the checkpoint");
      assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "cancel reopen issued a generation");
      await p3.close();
      console.log("  pending cancellation persisted and resolved to aborted");
    } catch (error) {
      await p3.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: a pending cancellation that completes concurrently resolves to the completed outcome");
{
  const sessionId = "rec-cancel-concurrent";
  const entries = textEntries({ id: "resp_cancel_conc", text: "Concluiu durante o cancelamento" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-cancel-conc",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "running",
      resumeSupported: true,
      cancelMode: "pending",
      events: [],
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-cancel-conc" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "300" }), label: "recovery-cancel-conc-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "cancelar com conclusao concorrente" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await p1.request({ type: "abort" }, 20_000);
  await p1.waitFor((record) => record.type === "agent_settled", { timeoutMs: 20_000, label: "abort settle" });
  await waitUntil(() => p1.notifications().some((message) => /cancellation pending/i.test(message)), 5_000, "pending cancellation notice");
  await p1.close();
  assert.equal(recoveryEntries(sessionId).at(-1).state, "cancel_pending");
  simulator.recovery.patch("req-cancel-conc", { status: "succeeded", events: recoveryEventsFrom(entries, "resp_cancel_conc") });
  const reopenMark = simulator.inferenceRequests().length;
  const p2 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_WAIT_MS: "300" }), label: "recovery-cancel-conc-p2" });
  try {
    const recovered = await p2.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant" && record.message?.stopReason === "stop", {
      timeoutMs: 30_000, label: "recovered concurrent completion",
    });
    await p2.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "settle concurrent completion" });
    assert.equal(messageText(recovered.record.message), "Concluiu durante o cancelamento");
    await p2.close();
    assert.equal(recoveryEntries(sessionId).at(-1).state, "completed", "concurrent completion did not close the checkpoint");
    assert.equal(simulator.inferenceRequests().slice(reopenMark).length, 0, "the concurrent-completion reopen issued a generation");
    console.log("  pending cancellation resolved via concurrent completion");
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway recovery real PI: unavailable recovery metadata preserves the checkpoint for reopen");
{
  const sessionId = "rec-ambiguous";
  const postMark = simulator.inferenceRequests().length;
  const entries = textEntries({ id: "resp_ambiguous", text: "Recuperado depois da falha de metadados" });
  const entryTexts = sequenced(entries);
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-ambiguous",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "uncertain",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      events: recoveryEventsFrom(entries, "resp_ambiguous"),
    });
    return sseResponse(entryTexts[0], { "x-request-id": "req-ambiguous" });
  });
  const rpc = createRpcSession({ sessionId, env: piEnv(), label: "recovery-ambig-p1" });
  try {
    await primeRpc(rpc);
    originServer.setIntercept((record) => record.url.startsWith("/v1/requests/")
      ? { status: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "upstream_error", message: "temporary metadata outage", retryable: true } }) }
      : undefined);
    const { start } = await rpc.promptAndSettle("metadados indisponiveis");
    originServer.clearIntercept();
    const ends = rpc.assistantEnds(start);
    assert.equal(ends.length, 1, "expected one terminal assistant message");
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.deepEqual(message.content, []);
    assertNonRetryableGatewayMessage(message, "metadata unavailable");
    assert.match(message.errorMessage, /recovery_blocked/);
    assert.match(message.errorMessage, /could not be read/);
    assert.match(message.errorMessage, /Request ID: req-ambiguous/);
    assert.match(message.errorMessage, /Idempotency-Key: pi-/);
    assert.equal(recoveryEntries(sessionId).at(-1).state, "pending", "an ambiguous failure closed the checkpoint");
    await rpc.close();
    const p2 = createRpcSession({ sessionId, env: piEnv(), label: "recovery-ambig-p2" });
    try {
      const recovered = await p2.waitFor((record) => record.type === "message_end" && record.message?.role === "assistant", { timeoutMs: 30_000, label: "recovered after metadata outage" });
      await p2.waitFor((record) => record.type === "agent_settled", { timeoutMs: 30_000, label: "settle after metadata outage" });
      assert.equal(messageText(recovered.record.message), "Recuperado depois da falha de metadados");
      await p2.close();
      assert.equal(simulator.inferenceRequests().slice(postMark).length, 1, "reopen issued another generation after the outage");
      assert.equal(recoveryEntries(sessionId).at(-1).state, "completed");
      console.log("  ambiguous metadata outage preserved the checkpoint");
    } catch (error) {
      await p2.close().catch(() => undefined);
      throw error;
    }
    simulator.setInference(() => Response.json({ error: { code: "budget_exhausted", message: "Sem saldo.", binding_rule: "connection.week", retryable: false, request_id: "gw-budget-pi" } }, {
      status: 429, headers: { "x-request-id": "gw-budget-pi" },
    }));
    const p3 = createRpcSession({ sessionId, env: piEnv(), label: "recovery-ambig-p3" });
    try {
      await primeRpc(p3);
      const { start: budgetStart } = await p3.promptAndSettle("orcamento confirmado");
      const budgetEnds = p3.assistantEnds(budgetStart);
      assert.equal(budgetEnds.length, 1);
      assert.equal(budgetEnds[0].stopReason, "error");
      assert.match(budgetEnds[0].errorMessage, /budget_exhausted/);
      await p3.close();
      assert.equal(recoveryEntries(sessionId).at(-1).state, "failed", "a confirmed pre-stream rejection did not close the checkpoint");
      assert.equal(recoveryEntries(sessionId).at(-1).logicalId, "gw-budget-pi");
      console.log("  confirmed pre-stream failure closed the checkpoint");
    } catch (error) {
      await p3.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    originServer.clearIntercept();
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

function appendSessionEntries(sessionId, builders) {
  const file = sessionFileFor(sessionId);
  const existing = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const used = new Set(existing.map((entry) => entry.id).filter(Boolean));
  let parentId = existing.at(-1)?.id ?? null;
  const lines = [];
  let counter = 0;
  for (const build of builders) {
    let id;
    do {
      counter += 1;
      id = `beef${counter.toString(16).padStart(4, "0")}`;
    } while (used.has(id));
    used.add(id);
    const entry = build(id, parentId);
    lines.push(JSON.stringify(entry));
    parentId = id;
  }
  fs.appendFileSync(file, `${lines.join("\n")}\n`);
}

console.log("gateway recovery real PI: a live slow owner keeps its replay claim regardless of age");
{
  const sessionId = "rec-claim-live";
  const postMark = simulator.inferenceRequests().length;
  const entries = toolCallEntries({ id: "resp_live_claim_tool", callId: "call_live_claim_1", itemId: "fc_live_claim_1" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-claim-live",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "uncertain",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      events: recoveryEventsFrom(entries, "resp_live_claim_tool"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-claim-live" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-liveclaim-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "dono vivo lento" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => {
    const checkpoint = latestPendingCheckpoint(sessionId);
    return checkpoint && checkpoint.logicalId === "req-claim-live";
  }, 5_000, "pending checkpoint for the live claim owner");
  await p1.killNow();
  const checkpoint = latestPendingCheckpoint(sessionId);
  const key = claimKeyFor(checkpoint, sessionId);
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    writeClaimRecord(key, {
      pid: sleeper.pid,
      token: "slow-live-owner",
      createdAt: Date.now() - 86_400_000,
      legacyExpiresAt: Date.now() - 3_600_000,
      checkpoint,
      sessionId,
    });
    const p2 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-liveclaim-p2" });
    try {
      await p2.waitFor((record) => record.type === "extension_ui_request" && record.method === "notify" && /could not be guaranteed|already claimed the replay/i.test(record.message ?? ""), {
        timeoutMs: 25_000, label: "live owner fail-closed notice",
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(p2.records.filter((record) => record.type === "tool_execution_start").length, 0, "a live owner claim was taken over");
      assert.equal(p2.assistantEnds().length, 0);
      assert.equal(simulator.inferenceRequests().slice(postMark).length, 1);
      assert.equal(readRecoveryClaim(claimsDir, key)?.owner.pid, sleeper.pid, "a live owner claim was rewritten");
      assert.equal(readRecoveryClaim(claimsDir, key)?.owner.token, "slow-live-owner");
      assert.equal(latestPendingCheckpoint(sessionId)?.stepId, checkpoint.stepId);
      await p2.close();
      console.log("  live owner claim kept regardless of age");
    } catch (error) {
      await p2.close().catch(() => undefined);
      throw error;
    }
  } finally {
    try { sleeper.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

console.log("gateway recovery real PI: branch revalidation under the claim blocks a stale replay");
{
  const sessionId = "rec-branch-claim";
  const callMark = simulator.recovery.calls().length;
  const entries = toolCallEntries({ id: "resp_branch_claim_tool", callId: "call_branch_1", itemId: "fc_branch_1" });
  const entryTexts = sequenced(entries);
  let postSeen;
  const postSeenPromise = new Promise((resolve) => { postSeen = resolve; });
  const statusScript = [];
  for (let index = 0; index < 24; index += 1) {
    statusScript.push({ status: "recovering", retry: 1 + (index % 3), maxRetries: 3, resumeSupported: true });
  }
  statusScript.push({ status: "uncertain", retry: 3, maxRetries: 3, resumeSupported: true });
  simulator.setInference((call) => {
    simulator.recovery.put({
      id: "req-branch-claim",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "recovering",
      retry: 0,
      maxRetries: 3,
      resumeSupported: true,
      statusScript,
      events: recoveryEventsFrom(entries, "resp_branch_claim_tool"),
    });
    const hanging = hangingStream(entryTexts[0], { "x-request-id": "req-branch-claim" });
    postSeen();
    return hanging.response;
  });
  const p1 = createRpcSession({ sessionId, env: piEnv(), flags: readToolFlags, label: "recovery-branchclaim-p1" });
  await primeRpc(p1);
  const promptResponse = await p1.request({ type: "prompt", message: "ramo sob claim" });
  assert.equal(promptResponse.success, true, "prompt was rejected");
  await postSeenPromise;
  await waitUntil(() => {
    const checkpoint = latestPendingCheckpoint(sessionId);
    return checkpoint && checkpoint.logicalId === "req-branch-claim";
  }, 5_000, "pending checkpoint for branch claim");
  await p1.killNow();
  const checkpoint = latestPendingCheckpoint(sessionId);
  const key = claimKeyFor(checkpoint, sessionId);
  const postMark = simulator.inferenceRequests().length;
  const p2 = createRpcSession({ sessionId, env: piEnv({ PI_GATEWAY_TEST_RECOVERY_POLL_MS: "25" }), flags: readToolFlags, label: "recovery-branchclaim-p2" });
  try {
    await waitUntil(() => simulator.recovery.calls().slice(callMark).some((call) => call.method === "GET" && call.path === "/v1/requests/req-branch-claim"), 20_000, "p2 recovery status polling");
    appendSessionEntries(sessionId, [
      (id, parentId) => ({
        type: "message", id, parentId, timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_branch_1|fc_branch_1", name: "read", arguments: { path: "notes.txt" } }],
          api: "openai-responses", provider: "gateway", model: ID_RESP_A,
          usage: { input: 6, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse", timestamp: Date.now(),
        },
      }),
      (id, parentId) => ({
        type: "message", id, parentId, timestamp: new Date().toISOString(),
        message: {
          role: "toolResult", toolCallId: "call_branch_1|fc_branch_1", toolName: "read",
          content: [{ type: "text", text: "TOOL-RESULT-BODY-123\n" }], isError: false, timestamp: Date.now(),
        },
      }),
      (id, parentId) => ({
        type: "custom", id, parentId, timestamp: new Date().toISOString(),
        customType: "gateway-recovery", data: { ...checkpoint, state: "completed", updatedAt: Date.now() },
      }),
    ]);
    await waitUntil(() => simulator.recovery.calls().slice(callMark).some((call) => call.method === "GET" && call.path === "/v1/jobs/req-branch-claim"), 20_000, "p2 job read after the status wait");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(simulator.recovery.calls().slice(callMark).some((call) => call.method === "GET" && call.path.startsWith("/v1/jobs/req-branch-claim/events")), false, "a stale process resumed job events after the branch progressed");
    assert.equal(p2.records.filter((record) => record.type === "tool_execution_start").length, 0, "a stale process executed the tool");
    assert.equal(p2.assistantEnds().length, 0, "a stale process produced an assistant message");
    assert.equal(simulator.inferenceRequests().slice(postMark).length, 0, "a stale process issued a generation");
    assert.equal(readRecoveryClaim(claimsDir, key), undefined, "the released claim was left behind after branch revalidation");
    await p2.close();
    console.log("  branch revalidation under the claim blocked the stale replay");
  } catch (error) {
    await p2.close().catch(() => undefined);
    throw error;
  }
}

assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
guard.assertNoViolations();
for (const process of processes) {
  if (process.exitCode === null) process.kill("SIGKILL");
}
await originServer.close();
console.log("gateway recovery TUI/RPC smoke: PASS");
