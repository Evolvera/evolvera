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
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(resolvePiSdkRoot(import.meta.url), "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
function assertNonRetryableGatewayMessage(message, label) {
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(message.errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${message.errorMessage}`);
  }
  assert.equal(isRetryableAssistantError(message), false, `${label}: PI classifier accepted retry: ${message.errorMessage}`);
  assert.equal(/billing/i.test(message.errorMessage), true, `${label}: missing billing marker: ${message.errorMessage}`);
  assert.match(message.errorMessage, /no automatic retry/i, `${label}: missing no automatic retry marker`);
}
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));

const TOKEN_A = "synthetic-inference-device-token-a";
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
const routeRespA = route({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" });
const routeRespB = route({ route_id: "route-resp-b", provider: "openai", model: "gpt-6.3-astra-b", name: "GPT Astra B", operation: "responses" });
const routeMsgA = route({ route_id: "route-msg-a", provider: "anthropic", model: "claude-sonnet-5-5", name: "Claude", operation: "messages" });
const routes = [routeRespA, routeRespB, routeMsgA];
const providers = [
  { id: "openai", health: "healthy", operations: ["responses"] },
  { id: "anthropic", health: "healthy", operations: ["messages"] },
];
const simulator = createGatewaySimulator({ accounts: [{ credential: TOKEN_A, profile: IDENTITY_A, providers, routes, revision: "rev-inf-1" }] });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
const account = gatewayCredentialAccount(origin, IDENTITY_A);
const SESSIONS = ["inf-session-stream", "inf-session-tool", "inf-session-errors", "inf-session-cache", "inf-session-local", "inf-session-retry", "inf-session-unexpected", "inf-tui-session"];
for (const session of SESSIONS) seedSyntheticSession(sandbox, session, "Seed conversation message.");
function seedVault(sessionIds) {
  const service = {};
  for (const session of sessionIds) {
    service[gatewayProfileAccount(session)] = JSON.stringify({ origin, account });
  }
  service[`credential:${account}`] = TOKEN_A;
  fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": service }), { mode: 0o600 });
}
seedVault(SESSIONS);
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
const noToolsFlags = [...commonFlags, "--no-tools"];
const readToolFlags = [...commonFlags, "--tools", "read"];
const ID_RESP_A = "openai/responses/route-resp-a";
const ID_RESP_B = "openai/responses/route-resp-b";
const ID_MSG_A = "anthropic/messages/route-msg-a";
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
  return { request, prompt, promptAndSettle, refreshCatalog, availableModels, setModel, waitFor, close, records, child };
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
  const transcriptPath = path.join(sandbox, `inference-tui-${label}.log`);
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

function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function byteChunks(text, size) {
  const bytes = encoder.encode(text);
  const chunks = [];
  for (let index = 0; index < bytes.length; index += size) chunks.push(bytes.slice(index, index + size));
  return chunks;
}
function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
function requestLastUserText(body) {
  return lastUserText(body, "input") || lastUserText(body, "messages");
}
function lastUserText(body, field) {
  if (Array.isArray(body?.[field])) {
    for (let index = body[field].length - 1; index >= 0; index -= 1) {
      const item = body[field][index];
      if (field === "messages" && item?.role === "user") {
        if (typeof item.content === "string") return item.content;
        if (Array.isArray(item.content)) return item.content.map((block) => block?.text ?? "").join(" ");
      }
      if (field === "input" && item?.role === "user") {
        if (typeof item.content === "string") return item.content;
        if (Array.isArray(item.content)) return item.content.map((block) => block?.text ?? "").join(" ");
      }
    }
  }
  return "";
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

function assistantEnds(rpc, fromIndex) {
  return rpc.records.slice(fromIndex).filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
}
function assistantUpdates(rpc, fromIndex) {
  return rpc.records.slice(fromIndex).filter((record) => record.type === "message_update").map((record) => record.assistantMessageEvent);
}
function messageText(message) {
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

console.log("gateway inference real PI: streaming, JSON equivalence and UTF-8");
{
  const rpc = createRpcSession({ sessionId: "inf-session-stream", env: piEnv(), label: "inference-rpc-stream" });
  try {
    await rpc.refreshCatalog();
    const models = await rpc.availableModels();
    const gatewayModels = models.filter((model) => model.provider === "gateway");
    assert.deepEqual(gatewayModels.map((model) => model.id).sort(), [ID_MSG_A, ID_RESP_A, ID_RESP_B].sort());
    assert.equal(models.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true, "direct provider model disappeared");
    assert.equal(models.some((model) => model.provider === "openai" && model.id === "gpt-4o-mini"), true, "direct openai model disappeared");
    await rpc.setModel(ID_RESP_A);

    const order = [];
    const streamGate = createGate();
    const expectedText = "Olá stream";
    simulator.setInference((call) => {
      const text = requestLastUserText(call.body);
      if (text.includes("stream path")) {
        const prefix = frames([
          ["", { type: "response.created", response: { id: "resp_stream" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_stream", role: "assistant", content: [] } }],
          ["", { type: "response.output_text.delta", output_index: 0, delta: "Olá " }],
        ]);
        const rest = frames([
          ["", { type: "response.output_text.delta", output_index: 0, delta: "stream" }],
          ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_stream", role: "assistant", content: [{ type: "output_text", text: expectedText }] } }],
          ["", { type: "response.completed", response: { id: "resp_stream", status: "completed", output: [], usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 } } }],
        ]);
        const chunks = [...byteChunks(prefix, 3), null, ...byteChunks(rest, 4)];
        return new Response(new ReadableStream({
          async start(controller) {
            for (const chunk of chunks) {
              if (chunk === null) {
                await streamGate.promise;
                order.push("producer-rest");
                continue;
              }
              controller.enqueue(chunk);
            }
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-stream-1", "x-gateway-cursor": "cur-stream-9" } });
      }
      if (text.includes("json path")) {
        return Response.json({
          id: "resp_json", status: "completed",
          output: [{ type: "message", id: "msg_json", role: "assistant", content: [{ type: "output_text", text: expectedText }] }],
          usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
        }, { headers: { "x-request-id": "gw-json-1" } });
      }
      return sseResponse(responsesSseText("unexpected"));
    });

    const streamStart = rpc.records.length;
    const streamPromptResponse = await rpc.request({ type: "prompt", message: "stream path" });
    assert.equal(streamPromptResponse.success, true);
    const deltaWait = await rpc.waitFor((record) => record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta", {
      fromIndex: streamStart, timeoutMs: 20_000, label: "real PI stream delta",
    });
    assert.equal(order.includes("producer-rest"), false, "first delta arrived only after the origin finished the stream");
    streamGate.release();
    const streamSettled = await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: streamStart, timeoutMs: 25_000, label: "real PI stream settle" });
    assert.ok(deltaWait.index < streamSettled.index, "first delta was not emitted before the turn ended");
    const streamMessage = assistantEnds(rpc, streamStart).at(-1);
    assert.equal(streamMessage.stopReason, "stop");
    assert.equal(messageText(streamMessage), expectedText, "fragmented UTF-8 stream produced different text");
    assert.equal(streamMessage.provider, "gateway");
    assert.equal(streamMessage.model, ID_RESP_A);
    assert.equal(streamMessage.usage.input, 11);
    assert.equal(streamMessage.usage.output, 4);
    assert.equal(streamMessage.usage.totalTokens, 15);
    assert.equal((streamMessage.diagnostics ?? []).some((entry) => entry.type === "gateway_usage_absent"), false);
    const streamDeltaDeltas = assistantUpdates(rpc, streamStart).filter((event) => event?.type === "text_delta").map((event) => event.delta).join("");
    assert.equal(streamDeltaDeltas, expectedText, "streamed deltas did not assemble the final text");

    const jsonStart = rpc.records.length;
    const jsonPromptResponse = await rpc.request({ type: "prompt", message: "json path" });
    assert.equal(jsonPromptResponse.success, true);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: jsonStart, timeoutMs: 25_000, label: "real PI json settle" });
    const jsonMessage = assistantEnds(rpc, jsonStart).at(-1);
    assert.equal(jsonMessage.stopReason, "stop");
    assert.equal(messageText(jsonMessage), expectedText, "JSON response path produced different text");
    assert.equal(jsonMessage.provider, "gateway");
    assert.equal(jsonMessage.model, ID_RESP_A);
    assert.equal(jsonMessage.usage.input, streamMessage.usage.input);
    assert.equal(jsonMessage.usage.output, streamMessage.usage.output);
    assert.equal(jsonMessage.usage.totalTokens, streamMessage.usage.totalTokens);
    const jsonUpdates = assistantUpdates(rpc, jsonStart).map((event) => event?.type);
    assert.equal(jsonUpdates.includes("text_start"), true);
    assert.equal(jsonUpdates.includes("text_delta"), true);
    assert.equal(jsonUpdates.includes("text_end"), true);
    const jsonSlice = rpc.records.slice(jsonStart);
    assert.equal(jsonSlice.filter((record) => record.type === "message_start" && record.message?.role === "assistant").length, 1);
    assert.equal(jsonSlice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").length, 1);

    const requests = simulator.inferenceRequests();
    const streamRequest = requests.find((call) => requestLastUserText(call.body).includes("stream path"));
    const jsonRequest = requests.find((call) => requestLastUserText(call.body).includes("json path"));
    assert.ok(streamRequest && jsonRequest);
    for (const request of [streamRequest, jsonRequest]) {
      assert.equal(request.provider, "openai");
      assert.equal(request.operation, "responses");
      assert.equal(request.routeId, "route-resp-a");
      assert.equal(request.authorization, `Bearer ${TOKEN_A}`);
      assert.equal(request.accept, "text/event-stream");
      assert.equal(request.body.model, "gpt-6.3-astra");
      assert.equal(request.rawBody.includes(TOKEN_A), false);
      assert.equal(request.rawBody.includes("ana@example.invalid"), false);
      const input = Array.isArray(request.body.input) ? request.body.input : [];
      assert.equal(input.filter((item) => item?.role === "developer" || item?.role === "system").length, 1, "transcript was converted more than once");
      const promptText = request === streamRequest ? "stream path" : "json path";
      assert.equal(JSON.stringify(input).split(promptText).length - 1, 1, "prompt text was duplicated in the request");
    }
    assert.notEqual(streamRequest.requestId, jsonRequest.requestId);

    const state = await rpc.request({ type: "get_state" });
    if (state.data.sessionFile && fs.existsSync(state.data.sessionFile)) {
      const sessionText = fs.readFileSync(state.data.sessionFile, "utf8");
      assertNoSecrets(sessionText, "PI session file");
    }
    const closed = await rpc.close();
    assertNoSecrets(JSON.stringify(closed.records), "real PI RPC records");
    console.log("  real PI streaming, JSON equivalence and UTF-8 ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: fragmented tool arguments executed once with correct IDs");
{
  const rpc = createRpcSession({ sessionId: "inf-session-tool", env: piEnv(), flags: readToolFlags, label: "inference-rpc-tool" });
  try {
    fs.writeFileSync(path.join(sandbox, "notes.txt"), "TOOL-RESULT-BODY-123\n");
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    let firstBody;
    let secondBody;
    let callCount = 0;
    simulator.setInference((call) => {
      callCount += 1;
      const input = Array.isArray(call.body.input) ? call.body.input : [];
      const toolOutput = input.find((item) => item?.type === "function_call_output");
      if (toolOutput) {
        secondBody = call.body;
        return sseResponse(responsesSseText("Read complete", "resp_tool_2"));
      }
      firstBody = call.body;
      return sseResponse(frames([
        ["", { type: "response.created", response: { id: "resp_tool_1" } }],
        ["", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_pi_1", call_id: "call_pi_1", name: "read", arguments: "" } }],
        ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"path\":" }],
        ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "\"notes.txt\"}" }],
        ["", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_pi_1", call_id: "call_pi_1", name: "read", arguments: "{\"path\":\"notes.txt\"}" } }],
        ["", { type: "response.completed", response: { id: "resp_tool_1", status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }],
      ]), { "x-request-id": "gw-tool-1" });
    });
    const mark = simulator.inferenceRequests().length;
    const { start } = await rpc.promptAndSettle("read notes.txt please");
    const slice = rpc.records.slice(start);
    const toolStarts = slice.filter((record) => record.type === "tool_execution_start" && record.toolName === "read");
    const toolEnds = slice.filter((record) => record.type === "tool_execution_end" && record.toolName === "read");
    assert.equal(toolStarts.length, 1, "read tool started more than once");
    assert.equal(toolEnds.length, 1, "read tool finished more than once");
    assert.equal(toolEnds[0].isError, false);
    assert.equal(JSON.stringify(toolEnds[0].result).includes("TOOL-RESULT-BODY-123"), true, "tool result did not contain the file body");
    assert.equal(toolStarts[0].toolCallId, "call_pi_1|fc_pi_1");
    const updates = assistantUpdates(rpc, start).map((event) => event?.type);
    assert.equal(updates.filter((type) => type === "toolcall_start").length, 1, "fragmented tool started more than once");
    assert.equal(updates.filter((type) => type === "toolcall_end").length, 1, "fragmented tool was released more than once");
    assert.equal(updates.filter((type) => type === "toolcall_delta").length >= 2, true);
    const assistantMessages = assistantEnds(rpc, start);
    assert.equal(assistantMessages.length, 2, "tool continuation did not produce two assistant messages");
    assert.equal(assistantMessages[0].stopReason, "toolUse");
    const toolCall = assistantMessages[0].content.find((block) => block.type === "toolCall");
    assert.deepEqual(toolCall, { type: "toolCall", id: "call_pi_1|fc_pi_1", name: "read", arguments: { path: "notes.txt" } });
    assert.equal(messageText(assistantMessages[1]), "Read complete");
    const toolResults = slice.filter((record) => record.type === "message_end" && record.message?.role === "toolResult").map((record) => record.message);
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].toolCallId, "call_pi_1|fc_pi_1");
    assert.equal(simulator.inferenceRequests().length - mark, 2, "tool roundtrip did not send exactly two inference requests");
    assert.ok(Array.isArray(firstBody.tools));
    assert.equal(firstBody.tools.some((tool) => tool.name === "read"), true, "read tool was not declared to the origin");
    assert.ok(secondBody);
    const functionCall = secondBody.input.find((item) => item?.type === "function_call");
    const functionCallOutput = secondBody.input.find((item) => item?.type === "function_call_output");
    assert.equal(functionCall.call_id, "call_pi_1");
    assert.equal(functionCall.name, "read");
    assert.equal(functionCallOutput.call_id, "call_pi_1");
    assert.equal(JSON.stringify(functionCallOutput.output).includes("TOOL-RESULT-BODY-123"), true);
    await rpc.close();
    console.log("  real PI fragmented tool call and continuation ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: stream errors keep diagnosis and do not retry");
{
  const rpc = createRpcSession({ sessionId: "inf-session-errors", env: piEnv(), label: "inference-rpc-errors" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference((call) => {
      const text = requestLastUserText(call.body);
      if (text.includes("cut stream")) {
        return sseResponse(frames([
          ["", { type: "response.created", response: { id: "resp_cut" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_cut", role: "assistant", content: [] } }],
          ["", { type: "response.output_text.delta", output_index: 0, delta: "parcial" }],
        ]), { "x-request-id": "gw-cut-1" });
      }
      if (text.includes("protoerror")) {
        return sseResponse(frames([
          ["message_start", { type: "message_start", message: { id: "msg_proto", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 12, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "parcial" } }],
          ["error", { type: "error", error: { type: "overloaded_error", message: "upstream overloaded" } }],
        ]), { "x-request-id": "gw-proto-1" });
      }
      if (text.includes("budget")) {
        return Response.json({ error: { code: "budget_exhausted", message: "Sem saldo disponível.", binding_rule: "connection.week", retryable: false, request_id: "gw-budget" } }, {
          status: 429, headers: { "x-request-id": "gw-budget", "retry-after": "5" },
        });
      }
      return sseResponse(responsesSseText("ok"));
    });

    async function errorTurn(message, labelText) {
      const start = rpc.records.length;
      const mark = simulator.inferenceRequests().length;
      const response = await rpc.request({ type: "prompt", message });
      assert.equal(response.success, true, `${labelText}: prompt rejected`);
      await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: start, timeoutMs: 25_000, label: labelText });
      const slice = rpc.records.slice(start);
      const ends = slice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
      assert.equal(ends.length, 1, `${labelText}: expected one assistant message`);
      assert.equal(simulator.inferenceRequests().length - mark, 1, `${labelText}: error caused another origin request`);
      assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, `${labelText}: PI auto-retried the request`);
      return { message: ends[0], slice };
    }

    const cut = await errorTurn("cut stream", "cut stream");
    assert.equal(cut.message.stopReason, "error");
    assert.deepEqual(cut.message.content, [], "cut stream left final text or a false tool in PI");
    assert.match(cut.message.errorMessage, /incomplete_response/);
    assert.match(cut.message.errorMessage, /after HTTP 200/);
    assert.match(cut.message.errorMessage, /no automatic retry/);
    assert.match(cut.message.errorMessage, /Idempotency-Key/);
    assertNonRetryableGatewayMessage(cut.message, "cut stream");
    const cutDiagnostic = (cut.message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(cutDiagnostic.phase, "incomplete");
    assert.equal(cutDiagnostic.code, "incomplete_response");
    assert.equal(cutDiagnostic.recovery.decision, "inspect-by-idempotency-key");

    await rpc.setModel(ID_MSG_A);
    const proto = await errorTurn("protoerror", "protocol error after start");
    assert.equal(proto.message.stopReason, "error");
    assert.deepEqual(proto.message.content, [], "post-200 error left final text or a false tool in PI");
    assert.match(proto.message.errorMessage, /stream_error/);
    assert.match(proto.message.errorMessage, /after HTTP 200/);
    assert.match(proto.message.errorMessage, /upstream capacity constrained/);
    assert.match(proto.message.errorMessage, /no automatic retry/);
    assertNonRetryableGatewayMessage(proto.message, "protocol error after start");
    assert.equal(proto.message.usage.input, 12, "consumed usage was lost on the post-200 error");
    const protoDiagnostic = (proto.message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(protoDiagnostic.phase, "stream");
    assert.equal(protoDiagnostic.code, "stream_error");
    assert.equal(protoDiagnostic.nativeMessage, "upstream overloaded");
    assert.equal(protoDiagnostic.usage.reported, true);
    assert.equal(protoDiagnostic.usage.input, 12);
    assert.equal(protoDiagnostic.recovery.decision, "inspect-by-idempotency-key");

    const budget = await errorTurn("budget", "budget exhausted");
    assert.equal(budget.message.stopReason, "error");
    assert.match(budget.message.errorMessage, /budget_exhausted/);
    assert.match(budget.message.errorMessage, /out of budget/);
    assert.match(budget.message.errorMessage, /HTTP 4xx/);
    assert.match(budget.message.errorMessage, /connection\.week/);
    assert.match(budget.message.errorMessage, /No automatic retry/);
    assertNonRetryableGatewayMessage(budget.message, "budget exhausted");
    const budgetDiagnostic = (budget.message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(budgetDiagnostic.phase, "pre-stream");
    assert.equal(budgetDiagnostic.code, "budget_exhausted");
    assert.equal(budgetDiagnostic.recovery.decision, "review-budget");
    assert.equal(budgetDiagnostic.recovery.retryable, false);
    assert.equal(budgetDiagnostic.bindingRule, "connection.week");
    await rpc.close();
    console.log("  real PI stream errors and no-retry behavior ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: prefix, cache, model switch and compaction");
{
  const rpc = createRpcSession({ sessionId: "inf-session-cache", env: piEnv(), label: "inference-rpc-cache" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    let summaryMode = false;
    let count = 0;
    const bodies = [];
    simulator.setInference((call) => {
      count += 1;
      bodies.push({ body: call.body, routeId: call.routeId, operation: call.operation, idempotencyKey: call.idempotencyKey });
      if (summaryMode) return sseResponse(responsesSseText("Compacted summary body.", `resp_sum_${count}`));
      return sseResponse(responsesSseText(`reply-${count}`, `resp_${count}`));
    });

    await rpc.promptAndSettle("alpha-one");
    await rpc.promptAndSettle("beta-two");
    assert.equal(bodies.length, 2);
    const [first, second] = bodies;
    assert.equal(typeof first.body.prompt_cache_key, "string");
    assert.equal(first.body.prompt_cache_key.length > 0, true);
    assert.equal(second.body.prompt_cache_key, first.body.prompt_cache_key, "continuation changed the prompt cache key");
    assert.deepEqual(second.body.input.slice(0, first.body.input.length), first.body.input, "continuation did not preserve the request prefix");
    assert.equal(second.body.input.length > first.body.input.length, true);
    assert.equal(second.body.model, "gpt-6.3-astra");

    await rpc.setModel(ID_RESP_B);
    await rpc.promptAndSettle("gamma-three");
    assert.equal(bodies.length, 3);
    const third = bodies[2];
    assert.equal(third.routeId, "route-resp-b");
    assert.equal(third.body.model, "gpt-6.3-astra-b");
    assert.equal(third.body.prompt_cache_key, first.body.prompt_cache_key, "model switch changed the prompt cache key");
    const semanticItems = (items) => items.map((item) => item && item.type === "message" ? { ...item, id: undefined } : item);
    assert.deepEqual(semanticItems(third.body.input.slice(0, second.body.input.length)), semanticItems(second.body.input), "model switch did not preserve the conversation prefix");
    assert.equal(JSON.stringify(third.body.input.slice(0, second.body.input.length)).includes("alpha-one"), true);
    assert.equal(JSON.stringify(third.body.input.slice(0, second.body.input.length)).includes("reply-1"), true);
    assert.notEqual(third.idempotencyKey, second.idempotencyKey);

    summaryMode = true;
    const compactStart = rpc.records.length;
    const compactResponse = await rpc.request({ type: "compact" }, 30_000);
    assert.equal(compactResponse.success, true, `compaction request failed: ${redact(JSON.stringify(compactResponse))}`);
    await rpc.waitFor((record) => record.type === "compaction_end", { fromIndex: compactStart, timeoutMs: 30_000, label: "real PI compaction" });
    summaryMode = false;
    const compactionRequests = bodies.length - 3;
    assert.equal(compactionRequests >= 1, true, "compaction did not use the Gateway model");
    await rpc.promptAndSettle("delta-four");
    assert.equal(bodies.length, 4 + compactionRequests);
    const afterCompaction = bodies.at(-1);
    assert.equal(JSON.stringify(afterCompaction.body).includes("delta-four"), true);
    const serialized = JSON.stringify(afterCompaction.body);
    assert.equal(serialized.includes("alpha-one"), false, "compaction resent superseded turns");
    assert.equal(serialized.includes("beta-two"), false, "compaction resent superseded turns");
    assert.equal(serialized.includes("gamma-three"), false, "compaction resent superseded turns");
    assert.equal(serialized.includes("Compacted summary body."), true, "compaction summary was not carried into the next request");
    assert.equal(afterCompaction.body.prompt_cache_key, first.body.prompt_cache_key);
    assert.equal(afterCompaction.body.model, "gpt-6.3-astra-b");
    assert.deepEqual(afterCompaction.body.input[0], first.body.input[0], "compaction changed the leading system prefix");
    await rpc.close();
    console.log("  real PI prefix, cache, model switch and compaction ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}


console.log("gateway inference real PI: local rejection sends no inference request");
{
  const rpc = createRpcSession({ sessionId: "inf-session-local", env: piEnv(), label: "inference-rpc-local" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    originServer.setIntercept((record) => record.url === "/v1/providers"
      ? {
        status: 403,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { code: "forbidden", message: "Synthetic catalog denied.", retryable: false } }),
      }
      : undefined);
    const refresh = await rpc.prompt("/gateway refresh");
    assert.equal(refresh.response.success, true);
    const deniedNotification = refresh.notifications.find((notification) => /permission denied/.test(notification.message));
    assert.ok(deniedNotification, `forbidden refresh did not notify: ${redact(JSON.stringify(refresh.notifications))}`);
    originServer.clearIntercept();
    const mark = simulator.inferenceRequests().length;
    const { start } = await rpc.promptAndSettle("local rejection");
    const ends = assistantEnds(rpc, start);
    assert.equal(ends.length, 1);
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.deepEqual(message.content, []);
    assert.match(message.errorMessage, /denied locally/);
    assert.match(message.errorMessage, /stale_route/);
    assert.match(message.errorMessage, /authorized catalog snapshot/);
    assert.match(message.errorMessage, /No request was sent/);
    assert.match(message.errorMessage, /Request ID:/);
    assertNonRetryableGatewayMessage(message, "local rejection");
    const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(diagnostic.phase, "local");
    assert.equal(diagnostic.code, "stale_route");
    assert.equal(diagnostic.recovery.decision, "none");
    assert.equal(simulator.inferenceRequests().length - mark, 0, "local rejection reached the inference origin");
    await rpc.close();
    console.log("  real PI local rejection ok");
  } catch (error) {
    originServer.clearIntercept();
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: transient Gateway failures never trigger PI auto-retry");
{
  const rpc = createRpcSession({ sessionId: "inf-session-retry", env: piEnv(), label: "inference-rpc-retry" });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    const originInferenceCount = () => originServer.requests.filter((record) => record.url.startsWith("/v1/inference/")).length;
    const scenarios = [
      {
        name: "rate limit",
        message: "retry rate limit",
        code: "rate_limited",
        decision: "manual-retry",
        response: () => Response.json({ error: { code: "rate_limited", message: "Too many requests for this device.", retryable: true } }, { status: 429, headers: { "retry-after": "2", "x-request-id": "gw-rate" } }),
        expectMessage: [/capacity limit/, /HTTP 4xx/, /Retry after 2/, /No automatic retry/],
        status: 429,
        nativeMessage: "Too many requests for this device.",
      },
      {
        name: "unavailable",
        message: "retry unavailable",
        code: "unavailable",
        decision: "manual-retry",
        response: () => Response.json({ error: { code: "unavailable", message: "Synthetic transient outage.", retryable: true } }, { status: 503, headers: { "x-request-id": "gw-unavail" } }),
        expectMessage: [/HTTP 5xx/, /not ready/, /No automatic retry/],
        status: 503,
        nativeMessage: "Synthetic transient outage.",
      },
      {
        name: "5xx server",
        message: "retry server",
        code: "http_error",
        decision: "inspect-by-idempotency-key",
        response: () => Response.json({ error: { code: "upstream_failure", message: "Synthetic upstream failed.", retryable: false } }, { status: 500, headers: { "x-request-id": "gw-500" } }),
        expectMessage: [/HTTP 5xx/, /no automatic retry/, /Billing may already be recorded/],
        status: 500,
        nativeMessage: "Synthetic upstream failed.",
      },
      {
        name: "timeout",
        message: "retry timeout",
        code: "timeout",
        decision: "inspect-by-idempotency-key",
        response: () => new Promise((resolve) => setTimeout(() => resolve(Response.json({ result: "late" })), 1200)),
        expectMessage: [/deadline exceeded/, /Billing may already be recorded/],
      },
    ];
    for (const scenario of scenarios) {
      simulator.setInference(scenario.response);
      const before = originInferenceCount();
      const recordsBefore = rpc.records.length;
      const promptResponse = await rpc.request({ type: "prompt", message: scenario.message });
      assert.equal(promptResponse.success, true, `${scenario.name}: prompt rejected: ${redact(JSON.stringify(promptResponse))}`);
      await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: recordsBefore, timeoutMs: 25_000, label: scenario.name });
      const slice = rpc.records.slice(recordsBefore);
      const ends = slice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
      assert.equal(ends.length, 1, `${scenario.name}: expected one terminal assistant message`);
      assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, `${scenario.name}: PI auto-retried`);
      const message = ends[0];
      assert.equal(message.stopReason, "error", `${scenario.name}: stop=${message.stopReason} content=${JSON.stringify(message.content).slice(0, 200)} err=${message.errorMessage}`);
      for (const pattern of scenario.expectMessage) assert.match(message.errorMessage, pattern, `${scenario.name}: ${message.errorMessage}`);
      assertNonRetryableGatewayMessage(message, scenario.name);
      assert.equal(originInferenceCount() - before, 1, `${scenario.name}: expected exactly one origin request`);
      const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
      assert.equal(diagnostic.phase, "pre-stream");
      assert.equal(diagnostic.code, scenario.code);
      if (scenario.status !== undefined) assert.equal(diagnostic.status, scenario.status);
      if (scenario.nativeMessage !== undefined) assert.equal(diagnostic.nativeMessage, scenario.nativeMessage);
      assert.equal(diagnostic.recovery.decision, scenario.decision);
      assert.equal(diagnostic.recovery.retryable, false);
      assert.equal(diagnostic.recovery.automatic, false);
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.equal(originInferenceCount() - before, 1, `${scenario.name}: retried after the PI backoff window`);
      const lateEnds = rpc.records.slice(recordsBefore).filter((record) => record.type === "message_end" && record.message?.role === "assistant");
      assert.equal(lateEnds.length, 1, `${scenario.name}: produced a second terminal message`);
    }
    originServer.setIntercept((record) => record.url.startsWith("/v1/inference/") ? { destroy: true } : undefined);
    simulator.setInference(() => sseResponse(responsesSseText("unreachable")));
    const beforeNetwork = originInferenceCount();
    const recordsBeforeNetwork = rpc.records.length;
    const networkPrompt = await rpc.request({ type: "prompt", message: "retry network" });
    assert.equal(networkPrompt.success, true);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: recordsBeforeNetwork, timeoutMs: 25_000, label: "network failure" });
    originServer.clearIntercept();
    const networkSlice = rpc.records.slice(recordsBeforeNetwork);
    const networkEnds = networkSlice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
    assert.equal(networkEnds.length, 1, "network failure: expected one terminal assistant message");
    const networkMessage = networkEnds[0];
    assert.equal(networkMessage.stopReason, "error");
    assert.match(networkMessage.errorMessage, /network/);
    assert.match(networkMessage.errorMessage, /Billing may already be recorded/);
    assertNonRetryableGatewayMessage(networkMessage, "network failure");
    assert.equal(networkSlice.filter((record) => record.type === "auto_retry_start").length, 0, "network failure triggered PI auto-retry");
    const networkDiagnostic = (networkMessage.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(networkDiagnostic.phase, "pre-stream");
    assert.equal(networkDiagnostic.code, "network");
    assert.equal(networkDiagnostic.recovery.decision, "inspect-by-idempotency-key");
    assert.equal(networkDiagnostic.recovery.retryable, false);
    assert.equal(networkDiagnostic.recovery.automatic, false);
    assert.equal(originInferenceCount() - beforeNetwork, 1, "network failure: expected exactly one origin request");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(originInferenceCount() - beforeNetwork, 1, "network failure retried after the PI backoff window");
    assert.equal(rpc.records.slice(recordsBeforeNetwork).filter((record) => record.type === "message_end" && record.message?.role === "assistant").length, 1);
    await rpc.close();
    console.log("  real PI transient failures do not trigger auto-retry ok");
  } catch (error) {
    originServer.clearIntercept();
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: unexpected internal failure is non-retryable with one request");
{
  const rpc = createRpcSession({
    sessionId: "inf-session-unexpected",
    env: piEnv({ PI_GATEWAY_TEST_UNEXPECTED_MARKER: "trigger unexpected internal failure" }),
    label: "inference-rpc-unexpected",
  });
  try {
    await rpc.refreshCatalog();
    await rpc.setModel(ID_RESP_A);
    simulator.setInference(() => sseResponse(responsesSseText("late origin answer", "resp_unexpected")));
    const originInferenceCount = () => originServer.requests.filter((record) => record.url.startsWith("/v1/inference/")).length;
    const before = originInferenceCount();
    const recordsBefore = rpc.records.length;
    const promptResponse = await rpc.request({ type: "prompt", message: "trigger unexpected internal failure" });
    assert.equal(promptResponse.success, true, `unexpected failure: prompt rejected: ${redact(JSON.stringify(promptResponse))}`);
    await rpc.waitFor((record) => record.type === "agent_settled", { fromIndex: recordsBefore, timeoutMs: 25_000, label: "unexpected internal failure" });
    const slice = rpc.records.slice(recordsBefore);
    const ends = slice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
    assert.equal(ends.length, 1, "unexpected failure: expected one terminal assistant message");
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "unexpected failure triggered PI auto-retry");
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assertNonRetryableGatewayMessage(message, "unexpected internal failure");
    assert.match(message.errorMessage, /billing may already be recorded/i);
    assert.match(message.errorMessage, /internal failure/);
    assert.equal(message.errorMessage.includes("internal_error"), false, "internal_error code leaked into the real PI message");
    const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(diagnostic.phase, "stream");
    assert.equal(diagnostic.code, "internal_error");
    assert.equal(diagnostic.ambiguous, true);
    assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
    assert.equal(diagnostic.recovery.retryable, false);
    assert.equal(diagnostic.recovery.automatic, false);
    assert.equal(typeof diagnostic.nativeMessage === "string" && diagnostic.nativeMessage.length > 0, true, "unexpected failure lost the raw cause in diagnostics");
    assert.equal(originInferenceCount() - before, 1, "unexpected failure: expected exactly one origin request");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(originInferenceCount() - before, 1, "unexpected failure retried after the PI backoff window");
    assert.equal(rpc.records.slice(recordsBefore).filter((record) => record.type === "message_end" && record.message?.role === "assistant").length, 1);
    await rpc.close();
    console.log("  real PI unexpected internal failure ok");
  } catch (error) {
    await rpc.close().catch(() => undefined);
    throw error;
  }
}

console.log("gateway inference real PI: TUI renders stream and errors");
{
  simulator.setInference((call) => {
    const text = requestLastUserText(call.body);
    if (text.includes("tui stream")) return sseResponse(responsesSseText("TUI olá answer", "resp_tui_1"));
    if (text.includes("tui error")) {
      return sseResponse(frames([
        ["", { type: "response.created", response: { id: "resp_tui_err" } }],
        ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_tui_err", role: "assistant", content: [] } }],
        ["", { type: "response.output_text.delta", output_index: 0, delta: "parcial" }],
      ]), { "x-request-id": "gw-tui-err" });
    }
    if (text.includes("tui budget")) {
      return Response.json({ error: { code: "budget_exhausted", message: "Sem saldo para a TUI.", binding_rule: "connection.week", retryable: false, request_id: "gw-tui-budget" } }, {
        status: 429, headers: { "x-request-id": "gw-tui-budget" },
      });
    }
    return sseResponse(responsesSseText("ok"));
  });
  const mark = simulator.inferenceRequests().length;
  const tui = await runTui({
    sessionId: "inf-tui-session",
    env: piEnv(),
    label: "inference-tui",
    steps: startupSteps([
      { send: "/gateway status\r" },
      { waitFor: "Connected to ", timeoutMs: 15_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 10_000 },
      { send: "/model gateway/openai/responses/route-resp-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "tui stream\r" },
      { waitFor: "TUI olá answer", timeoutMs: 20_000 },
      { sleepMs: 400 },
      { send: "tui error\r" },
      { waitFor: "Error: Gateway", timeoutMs: 20_000 },
      { sleepMs: 400 },
      { send: "tui budget\r" },
      { waitFor: "budget_exhausted", timeoutMs: 20_000 },
      { sleepMs: 300 },
    ]),
  });
  const flat = tui.transcript
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\s+/g, " ");
  assert.equal(flat.includes(ID_RESP_A), true, "TUI did not select the Gateway model");
  assert.equal(flat.includes("TUI olá answer"), true, "TUI did not render the streamed answer");
  assert.equal(flat.includes("Gateway response incomplete after HTTP 200"), true, "TUI did not render the incomplete stream diagnosis");
  assert.equal(flat.includes("incomplete_response"), true);
  assert.equal(flat.includes("no automatic retry"), true);
  assert.equal(flat.includes("Idempotency-Key"), true);
  assert.equal(flat.includes("budget_exhausted"), true, "TUI did not render the budget error");
  assert.equal(flat.includes("out of budget"), true);
  assert.equal(flat.includes("HTTP 4xx"), true);
  const added = simulator.inferenceRequests().length - mark;
  assert.equal(added, 3, `TUI conversation sent ${added} inference requests instead of 3`);
  const tuiRequests = simulator.inferenceRequests().slice(mark);
  assert.equal(tuiRequests.every((call) => call.authorization === `Bearer ${TOKEN_A}`), true);
  assert.equal(tuiRequests.some((call) => call.rawBody.includes(TOKEN_A)), false);
  console.log("  real PI TUI stream and errors ok");
}

assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
guard.assertNoViolations();
for (const process of processes) {
  if (process.exitCode === null) process.kill("SIGKILL");
}
await originServer.close();
console.log("gateway inference TUI/RPC smoke: PASS");
