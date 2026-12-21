import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnvironment, establishIsolation, networkGuardEnvironment, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import {
  assertGatewaySettingsUnchanged,
  createTestCertificate,
  listFiles,
  markGatewaySettingsSnapshot,
  readVaultStore,
  startSimulatorOrigin,
} from "./lib/gateway-harness.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const ptyDriverPath = path.join(repoRoot, "extensions/test/lib/pty-session.py");
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const piCliPath = path.join(sdkRoot, "dist/bundle/cli.js");
const vaultExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts");
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { writeGatewayCorporateProfile } = await jiti.import(path.join(repoRoot, "extensions/gateway/corporate-profile.ts"));
const retryModule = await import(pathToFileURL(path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;

const TOKEN_A = "synthetic-corp-device-token-a";
const TOKEN_B = "synthetic-corp-device-token-b";
const LOCAL_REFUSELESS_KEY = "synthetic-corp-direct-refuseless-key";
const ORIGIN_KEY_SENTINEL = "synthetic-corp-origin-openai-key";
const DIRECT_MODEL_ID = "deepseek-v4.1-flash-1214";
const SECRETS = [TOKEN_A, TOKEN_B, LOCAL_REFUSELESS_KEY, ORIGIN_KEY_SENTINEL, "ana@example.invalid", "bruno@example.invalid"];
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
    context: 100000, max_output: 4096, input: ["text"], efforts: ["low", "medium", "high"],
    fast: false, persistent: false, ...overrides,
  };
}
const ROUTE_A1 = route({ route_id: "route-corp-a1", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" });
const ROUTE_A2 = route({ route_id: "route-corp-a2", provider: "openai", model: "gpt-6.3-astra-b", name: "GPT Astra B", operation: "responses" });
const ROUTE_A_IMAGE = route({ route_id: "route-corp-img", provider: "openai", model: "gpt-image-corp", operation: "image", context: 32000, max_output: 4000, efforts: [] });
const ROUTE_B1 = route({ route_id: "route-corp-b1", provider: "openai", model: "gpt-6.3-astra-b1", name: "GPT Astra B1", operation: "responses" });
const ID_A1 = "openai/responses/route-corp-a1";
const ID_A2 = "openai/responses/route-corp-a2";
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const IDENTITY_B = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };
const providersA = [{ id: "openai", health: "healthy", operations: ["responses", "image"] }];
const providersB = [{ id: "openai", health: "healthy", operations: ["responses"] }];
const simulator = createGatewaySimulator({
  accounts: [
    { credential: TOKEN_A, profile: IDENTITY_A, providers: providersA, routes: [ROUTE_A1, ROUTE_A2, ROUTE_A_IMAGE], revision: "rev-corp-a1" },
    { credential: TOKEN_B, profile: IDENTITY_B, providers: providersB, routes: [ROUTE_B1], revision: "rev-corp-b1" },
  ],
});
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const accountA = gatewayCredentialAccount(origin, IDENTITY_A);
const accountB = gatewayCredentialAccount(origin, IDENTITY_B);
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
const defaultAgentDir = path.join(sandbox, "agent-default");
const corpProfileFile = path.join(agentDir, "gateway", "corporate-profile.json");
const corpMarkerFile = path.join(agentDir, "gateway", "corporate-profile.marker");
const tamperAgentDir = path.join(sandbox, "agent-tamper");
const guard = networkGuardEnvironment(sandbox);

function seedAgentSession(targetAgentDir, sessionId, text = "Seed conversation message.") {
  const projectDir = path.join(targetAgentDir, "sessions", `--${sandbox.replace(/^\/+/, "").replace(/[/\\:]/g, "-")}--`);
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox },
    {
      type: "message", id: "00000001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: text, timestamp: 1_767_225_601_000 },
    },
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

function setupAgentDir(targetAgentDir) {
  fs.mkdirSync(path.join(targetAgentDir, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(targetAgentDir, "settings.json"), `${JSON.stringify({
    theme: "dark",
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 15, maxAgentDelayMs: 300, provider: { maxRetries: 1, maxRetryDelayMs: 100 } },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(targetAgentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: ORIGIN_KEY_SENTINEL } }, null, 2)}\n`);
  fs.writeFileSync(path.join(targetAgentDir, "models.json"), `${JSON.stringify({
    providers: {
      refuseless: {
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: LOCAL_REFUSELESS_KEY,
        models: [{
          id: DIRECT_MODEL_ID, name: "Synthetic Refuseless", reasoning: true, input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096,
        }],
      },
    },
  }, null, 2)}\n`);
  const wrappers = {
    "gateway-fixture.ts": vaultExtensionPath,
    "model-fallback.ts": path.join(repoRoot, "extensions/model-fallback.ts"),
    "deep-fast.ts": path.join(repoRoot, "extensions/deep-fast.ts"),
  };
  for (const [name, target] of Object.entries(wrappers)) {
    fs.writeFileSync(path.join(targetAgentDir, "extensions", name), `import register from ${JSON.stringify(target)};\nexport default register;\n`);
  }
  fs.writeFileSync(path.join(targetAgentDir, "extensions", "package.json"), `${JSON.stringify({
    name: "gateway-profile-test-extensions",
    version: "1.0.0",
    pi: { extensions: Object.keys(wrappers).map((name) => `./${name}`) },
  }, null, 2)}\n`);
}

setupAgentDir(agentDir);
setupAgentDir(defaultAgentDir);
for (const session of ["corp-session-a", "corp-session-tool", "corp-session-revoked", "corp-session-offline"]) {
  seedAgentSession(agentDir, session);
}
assert.equal(writeGatewayCorporateProfile(origin, { allowLoopback: true, agentDir: agentDir }), origin);
setupAgentDir(tamperAgentDir);
seedAgentSession(tamperAgentDir, "corp-session-tamper");
assert.equal(writeGatewayCorporateProfile(origin, { allowLoopback: true, agentDir: tamperAgentDir }), origin);
const tamperProfileFile = path.join(tamperAgentDir, "gateway", "corporate-profile.json");
const tamperMarkerFile = path.join(tamperAgentDir, "gateway", "corporate-profile.marker");
const vaultService = {};
for (const session of ["corp-session-tool", "corp-session-offline"]) {
  vaultService[gatewayProfileAccount(session)] = JSON.stringify({ origin, account: accountA });
}
vaultService[`credential:${accountA}`] = TOKEN_A;
vaultService[gatewayProfileAccount("corp-session-revoked")] = JSON.stringify({ origin, account: accountB });
vaultService[`credential:${accountB}`] = TOKEN_B;
fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": vaultService }), { mode: 0o600 });
const authBefore = fs.readFileSync(path.join(agentDir, "auth.json"), "utf8");
const modelsBefore = fs.readFileSync(path.join(agentDir, "models.json"), "utf8");
const defaultAuthBefore = fs.readFileSync(path.join(defaultAgentDir, "auth.json"), "utf8");
const defaultModelsBefore = fs.readFileSync(path.join(defaultAgentDir, "models.json"), "utf8");
const profileBefore = fs.readFileSync(corpProfileFile, "utf8");
const markerBefore = fs.readFileSync(corpMarkerFile, "utf8");
const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);

function piEnv(targetAgentDir, overrides = {}) {
  const env = {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultFile,
    PI_GATEWAY_TEST_INFERENCE_TIMEOUT_MS: "500",
    PI_CODING_AGENT_DIR: targetAgentDir,
    ...guard.env,
    ...overrides,
  };
  delete env.PI_GATEWAY_URL;
  return env;
}

const transcripts = [];
const processes = [];
const baseFlags = ["--offline", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates"];
const noToolsFlags = [...baseFlags, "--no-tools"];
const readToolFlags = [...baseFlags, "--tools", "read"];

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

function createRpcSession({ targetAgentDir, sessionId, env, flags = noToolsFlags, label }) {
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...flags, "--session-id", sessionId], {
    cwd: sandbox, env: env ?? piEnv(targetAgentDir), stdio: ["pipe", "pipe", "pipe"],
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
    const id = payload.id ?? `profile-request-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label}: RPC ${payload.type} timed out. ${redact(stderrText.slice(-1200))}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }
  async function waitFor(predicate, { timeoutMs = 20_000, fromIndex = 0, waitLabel = "record" } = {}) {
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
    const settled = await waitFor((record) => record.type === "agent_settled", { timeoutMs, fromIndex: start, waitLabel: "agent_settled" });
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
  async function setModel(modelId, provider = "gateway", expectSuccess = true) {
    const response = await request({ type: "set_model", provider, modelId });
    if (expectSuccess) assert.equal(response.success, true, `${label}: set_model failed: ${redact(JSON.stringify(response))}`);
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

function destinationLabel() {
  const url = new URL(origin);
  return `${url.hostname}:${url.port || "443"}`;
}

function loginSteps(token) {
  return [
    { send: "/gateway login\r" },
    { waitFor: "Confirm Gateway destination?", timeoutMs: 8_000 },
    { waitFor: `Send the device credential over HTTPS to ${destinationLabel()}?`, timeoutMs: 4_000 },
    { send: "\r", pauseMs: 300 },
    { waitFor: "Gateway device credential", timeoutMs: 8_000 },
    { send: token, pauseMs: 350 },
    { waitFor: "•", timeoutMs: 4_000 },
    { send: "\r", pauseMs: 250 },
  ];
}

async function runTui({ targetAgentDir, sessionId, env, steps, label }) {
  const transcriptPath = path.join(sandbox, `profile-tui-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...noToolsFlags, "--session-id", sessionId],
    cwd: sandbox,
    env: env ?? piEnv(targetAgentDir),
    transcript: transcriptPath,
    steps,
    exitTimeoutMs: 8_000,
  };
  const driver = await runProcess("python3", [ptyDriverPath], {
    env: cleanEnvironment(sandbox),
    input: JSON.stringify(config),
    timeoutMs: 85_000,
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
function assistantEnds(rpc, fromIndex) {
  return rpc.records.slice(fromIndex).filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
}
function directRequests(fromIndex = 0) {
  return originServer.requests.slice(fromIndex).filter((record) => record.method === "POST" && record.url.startsWith("/v1/chat/completions"));
}
function proxyRequests(fromIndex = 0) {
  return originServer.requests.slice(fromIndex);
}

try {
  console.log("gateway corporate profile real PI: onboarding, catalog, reload and status");
  {
    const loginStart = originServer.requests.length;
    const loginA = await runTui({
      targetAgentDir: agentDir,
      sessionId: "corp-session-a",
      label: "corp-login-a",
      steps: startupSteps([
        ...loginSteps(TOKEN_A),
        { waitFor: "Connected to ", timeoutMs: 12_000 },
        { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
        { send: "/gateway status\r" },
        { waitFor: "providers: openai", timeoutMs: 8_000 },
        { waitFor: "models: 2", timeoutMs: 4_000 },
        { send: "/reload\r" },
        { sleepMs: 1600 },
        { send: "/gateway status\r" },
        { waitFor: "Connected to ", timeoutMs: 15_000 },
        { waitFor: "providers: openai", timeoutMs: 5_000 },
        { send: "/gateway refresh\r" },
        { waitFor: "Gateway catalog unchanged (revision rev-corp-a1, 2 model(s))", timeoutMs: 15_000 },
      ]),
    });
    assert.equal(loginA.transcript.includes(TOKEN_A), false, "TUI transcript leaked the credential");
    assert.match(loginA.transcript, /Connected to https:\/\/127\.0\.0\.1/);
    assert.equal(loginA.transcript.includes("Failed to load extension"), false, "reload failed the connector");
    assert.equal(loginA.transcript.includes("Gateway origin"), false, "the corporate destination prompted for an origin instead of using the configured profile");
    assert.match(loginA.transcript, /Credential: /);
    const loginRequests = originServer.requests.slice(loginStart);
    assert.ok(loginRequests.some((record) => record.url === "/v1/me" && record.authorization === `Bearer ${TOKEN_A}`));
    assert.ok(loginRequests.some((record) => record.url === "/v1/providers" && record.authorization === `Bearer ${TOKEN_A}`));
    assert.ok(loginRequests.some((record) => record.url === "/v1/models" && record.authorization === `Bearer ${TOKEN_A}`));
    for (const record of loginRequests) {
      assert.ok(["/v1/me", "/v1/providers", "/v1/models"].includes(record.url), `unexpected corporate login endpoint ${record.url}`);
      assert.equal(record.authorization, `Bearer ${TOKEN_A}`);
    }
    assert.equal(directRequests(loginStart).length, 0, "corporate onboarding reached a direct provider");
    const vaultAfterLogin = readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {};
    assert.equal(Object.values(vaultAfterLogin).includes(TOKEN_A), true, "login did not store the device credential in the test vault");
    assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), authBefore);
    assert.equal(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"), modelsBefore);
    assert.equal(fs.readFileSync(corpProfileFile, "utf8"), profileBefore);
    guard.assertNoViolations();
  }

  console.log("gateway corporate profile real PI: restricted selection, usage and tool conversation");
  {
    const tool = createRpcSession({ targetAgentDir: agentDir, sessionId: "corp-session-tool", flags: readToolFlags, label: "corp-tool" });
    try {
      await tool.refreshCatalog();
      const models = await tool.availableModels();
      for (const model of models) assert.ok(["gateway", "fallback"].includes(model.provider), `direct model remained selectable in corporate mode: ${model.provider}/${model.id}`);
      assert.deepEqual(models.filter((model) => model.provider === "gateway").map((model) => model.id).sort(), [ID_A1, ID_A2].sort());
      const rejectedRefuseless = await tool.setModel(DIRECT_MODEL_ID, "refuseless", false);
      assert.equal(rejectedRefuseless.success, false);
      assert.match(rejectedRefuseless.error ?? "", /Model not found/);
      const rejectedOpenai = await tool.setModel("gpt-4o-mini", "openai", false);
      assert.equal(rejectedOpenai.success, false);
      await tool.setModel(ID_A1);
      const status = await tool.prompt("/gateway status");
      const statusText = status.notifications.at(-1)?.message ?? "";
      assert.match(statusText, /Connected to https:\/\/127\.0\.0\.1/);
      assert.match(statusText, /a\*\*\*@example\.invalid \(org-a\); providers: openai/);
      assert.match(statusText, /models: 2/);
      const refresh = await tool.prompt("/gateway refresh");
      assert.match(refresh.notifications.at(-1)?.message ?? "", /Gateway catalog (refreshed|unchanged) \(revision rev-corp-a1, 2 model\(s\)\)/);
      const usage = await tool.prompt("/gateway usage");
      const detail = usage.notifications.at(-1)?.message ?? "";
      assert.match(detail, /^Gateway usage · route route-corp-a1/m);
      assert.match(detail, /effective balance: US\$ 0\.00/);
      assert.match(detail, /official quota:/);

      fs.writeFileSync(path.join(sandbox, "notes.txt"), "TOOL-RESULT-BODY-123\n");
      let callCount = 0;
      simulator.setInference((call) => {
        callCount += 1;
        const input = Array.isArray(call.body?.input) ? call.body.input : [];
        const toolOutput = input.find((item) => item?.type === "function_call_output");
        if (toolOutput) return sseResponse(responsesSseText("Read complete", "resp_corp_tool_2"));
        return sseResponse(frames([
          ["", { type: "response.created", response: { id: "resp_corp_tool_1" } }],
          ["", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_corp_1", call_id: "call_corp_1", name: "read", arguments: "" } }],
          ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"path\":" }],
          ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "\"notes.txt\"}" }],
          ["", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_corp_1", call_id: "call_corp_1", name: "read", arguments: "{\"path\":\"notes.txt\"}" } }],
          ["", { type: "response.completed", response: { id: "resp_corp_tool_1", status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }],
        ]), { "x-request-id": "gw-corp-tool-1" });
      });
      const inferenceMark = simulator.inferenceRequests().length;
      const { start } = await tool.promptAndSettle("read notes.txt please");
      const slice = tool.records.slice(start);
      const toolStarts = slice.filter((record) => record.type === "tool_execution_start" && record.toolName === "read");
      const toolEnds = slice.filter((record) => record.type === "tool_execution_end" && record.toolName === "read");
      assert.equal(toolStarts.length, 1, "read tool started more than once in corporate mode");
      assert.equal(toolEnds.length, 1, "read tool finished more than once in corporate mode");
      assert.equal(toolEnds[0].isError, false);
      assert.equal(JSON.stringify(toolEnds[0].result).includes("TOOL-RESULT-BODY-123"), true, "corporate tool result did not contain the file body");
      const assistantMessages = slice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
      assert.equal(assistantMessages.length, 2, "corporate tool continuation did not produce two assistant messages");
      assert.equal(assistantMessages[0].stopReason, "toolUse");
      assert.equal(assistantMessages[1].stopReason, "stop");
      const calls = simulator.inferenceRequests().slice(inferenceMark);
      assert.equal(calls.length, 2, "corporate tool roundtrip did not send exactly two inference requests");
      assert.equal(calls[0].authorization, `Bearer ${TOKEN_A}`);
      assert.equal(calls[0].routeId, "route-corp-a1");
      assert.equal(callCount, 2);
      simulator.setInference(undefined);
      guard.assertNoViolations();
    } finally {
      simulator.setInference(undefined);
      await tool.close();
    }

    const reconnect = createRpcSession({ targetAgentDir: agentDir, sessionId: "corp-session-tool", label: "corp-reconnect" });
    try {
      const messages = await reconnect.request({ type: "get_messages" });
      assert.equal(messages.success, true);
      const history = JSON.stringify(messages.data?.messages ?? []);
      assert.equal(history.includes("Seed conversation message."), true, "reconnect lost the synthetic session history");
      assert.equal(history.includes("TOOL-RESULT-BODY-123"), true, "reconnect lost the corporate tool result");
      const status = await reconnect.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /Connected to https:\/\/127\.0\.0\.1/);
      assert.match(status.notifications.at(-1)?.message ?? "", /providers: openai/);
      const models = await reconnect.availableModels();
      assert.equal(models.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "reconnect exposed direct providers in corporate mode");
    } finally {
      await reconnect.close();
    }
    console.log("  login -> catalog -> tool conversation -> reconnect ok");
  }

  console.log("gateway corporate profile real PI: offline Gateway never uses a direct provider");
  {
    originServer.setIntercept(() => ({ destroy: true }));
    const offlineMark = originServer.requests.length;
    const offline = createRpcSession({ targetAgentDir: agentDir, sessionId: "corp-session-offline", label: "corp-offline" });
    try {
      const status = await offline.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /Gateway offline:/);
      assert.match(status.notifications.at(-1)?.message ?? "", /\[network\]/);
      const refresh = await offline.prompt("/gateway refresh");
      assert.match(refresh.notifications.at(-1)?.message ?? "", /\[network\]|offline/i);
      const models = await offline.availableModels();
      assert.equal(models.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "offline corporate mode exposed direct providers");
      const vaultOffline = readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {};
      assert.equal(Object.values(vaultOffline).includes(TOKEN_A), true, "an offline Gateway removed the stored credential");
      assert.equal(directRequests(offlineMark).length, 0, "offline corporate mode reached a direct provider");
    } finally {
      await offline.close();
    }
    const offlineDirect = createRpcSession({
      targetAgentDir: agentDir,
      sessionId: "corp-session-offline-direct",
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "corp-offline-direct",
    });
    try {
      const mark = originServer.requests.length;
      const blocked = await offlineDirect.prompt("offline direct probe");
      assert.equal(blocked.response.success, true);
      assert.equal(blocked.response.data?.disposition, "handled");
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Gateway access is configured/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /direct providers stay unused/);
      assert.equal(directRequests(mark).length, 0, "offline corporate subprocess reached a direct provider");
      const status = await offlineDirect.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
    } finally {
      await offlineDirect.close();
    }
    originServer.setIntercept(undefined);
    originServer.clearIntercept();
    guard.assertNoViolations();
  }

  console.log("gateway corporate profile real PI: local logout keeps the operator profile and personal credentials");
  {
    const logout = createRpcSession({ targetAgentDir: agentDir, sessionId: "corp-session-tool", label: "corp-logout" });
    try {
      const beforeStatus = await logout.prompt("/gateway status");
      assert.match(beforeStatus.notifications.at(-1)?.message ?? "", /Connected to https:\/\/127\.0\.0\.1/);
      const before = originServer.requests.length;
      const logoutResult = await logout.prompt("/gateway logout");
      assert.match(logoutResult.notifications.at(-1)?.message ?? "", /Gateway disconnected from this PI session; the device credential was not revoked/);
      assert.equal(originServer.requests.length, before, "local logout sent a network request");
      assert.equal(JSON.stringify(readVaultStore(vaultFile)).includes(TOKEN_A), false, "logout kept the device credential");
      assert.equal(fs.readFileSync(corpProfileFile, "utf8"), profileBefore, "logout changed the corporate profile");
      assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), authBefore);
      assert.equal(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"), modelsBefore);
      const afterStatus = await logout.prompt("/gateway status");
      assert.match(afterStatus.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
      const models = await logout.availableModels();
      assert.equal(models.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "logout exposed direct providers in corporate mode");
    } finally {
      await logout.close();
    }
    guard.assertNoViolations();
  }

  console.log("gateway corporate profile real PI: revoked key blocks fallback and direct routing");
  {
    simulator.revoke(TOKEN_B);
    const revoked = createRpcSession({ targetAgentDir: agentDir, sessionId: "corp-session-revoked", label: "corp-revoked" });
    try {
      const deadline = Date.now() + 5_000;
      let statusText = "";
      let models;
      do {
        const status = await revoked.prompt("/gateway status");
        statusText = status.notifications.at(-1)?.message ?? "";
        models = await revoked.availableModels();
        if (/Configure a Gateway device credential|Gateway access revoked/.test(statusText)
          && !models.some((model) => model.provider === "refuseless" || model.provider === "openai")) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      } while (Date.now() < deadline);
      assert.match(statusText, /Configure a Gateway device credential|Gateway access revoked/);
      const vaultAfterRevoke = readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {};
      assert.equal(JSON.stringify(vaultAfterRevoke).includes(TOKEN_B), false, "revoked credential remained in the vault");
      assert.equal(fs.readFileSync(corpProfileFile, "utf8"), profileBefore);
      assert.equal(models.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "revoked corporate mode exposed direct providers");
      const rejectedDirect = await revoked.setModel(DIRECT_MODEL_ID, "refuseless", false);
      assert.equal(rejectedDirect.success, false);
      assert.match(rejectedDirect.error ?? "", /Model not found/);
      await revoked.setModel("luna", "fallback");
      const mark = originServer.requests.length;
      const inferenceMark = simulator.inferenceRequests().length;
      const { start } = await revoked.promptAndSettle("revoked corporate probe");
      const message = assistantEnds(revoked, start).at(-1);
      assert.equal(message.stopReason, "error");
      assert.match(message.errorMessage, /Gateway access is configured/);
      assert.match(message.errorMessage, /Direct providers stay unused/);
      assert.match(message.errorMessage, /\/gateway login/);
      assert.equal(isRetryableAssistantError(message), false, "revoked corporate block message was retryable");
      assert.equal(directRequests(mark).length, 0, "revoked corporate mode reached a direct provider");
      assert.equal(simulator.inferenceRequests().length, inferenceMark, "revoked corporate mode reached Gateway inference");
      assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), authBefore);
      assert.equal(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"), modelsBefore);
    } finally {
      await revoked.close();
    }
    const subprocess = createRpcSession({
      targetAgentDir: agentDir,
      sessionId: "corp-session-subprocess",
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "corp-subprocess",
    });
    try {
      const mark = originServer.requests.length;
      const deadline = Date.now() + 5_000;
      let subprocessModels = await subprocess.availableModels();
      while (Date.now() < deadline && subprocessModels.some((model) => model.provider === "refuseless" || model.provider === "openai")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        subprocessModels = await subprocess.availableModels();
      }
      assert.equal(subprocessModels.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "corporate subprocess exposed direct providers");
      const blocked = await subprocess.prompt("subprocess direct probe");
      assert.equal(blocked.response.success, true);
      assert.equal(blocked.response.data?.disposition, "handled");
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Gateway access is configured/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /direct providers stay unused/);
      assert.equal(directRequests(mark).length, 0, "corporate subprocess reached a direct provider");
      const status = await subprocess.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
    } finally {
      await subprocess.close();
    }
    guard.assertNoViolations();
  }

  console.log("gateway corporate profile real PI: marker tamper fails closed");
  {
    fs.rmSync(tamperProfileFile, { force: true });
    const markMissing = originServer.requests.length;
    const missing = createRpcSession({
      targetAgentDir: tamperAgentDir,
      sessionId: "corp-session-tamper",
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "corp-tamper-missing",
    });
    try {
      const deadline = Date.now() + 5_000;
      let tamperModels = await missing.availableModels();
      while (Date.now() < deadline && tamperModels.some((model) => model.provider === "refuseless" || model.provider === "openai")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        tamperModels = await missing.availableModels();
      }
      assert.equal(tamperModels.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "marker without a profile exposed direct providers");
      const blocked = await missing.prompt("missing profile direct probe");
      assert.equal(blocked.response.success, true);
      assert.equal(blocked.response.data?.disposition, "handled");
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Gateway access is configured/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /missing while the corporate mode marker exists/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Repair the corporate Gateway profile with install\.sh/);
      const status = await missing.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /missing while the corporate mode marker exists/);
      assert.match(status.notifications.at(-1)?.message ?? "", /\[configuration\]/);
      assert.equal(directRequests(markMissing).length, 0, "marker without a profile reached a direct provider");
    } finally {
      await missing.close();
    }
    fs.writeFileSync(tamperProfileFile, `${JSON.stringify({ version: 1, origin: "https://other-gateway.synthetic.invalid" }, null, 2)}\n`, { mode: 0o600 });
    const markMismatch = originServer.requests.length;
    const mismatch = createRpcSession({
      targetAgentDir: tamperAgentDir,
      sessionId: "corp-session-tamper",
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "corp-tamper-mismatch",
    });
    try {
      const deadline = Date.now() + 5_000;
      let tamperModels = await mismatch.availableModels();
      while (Date.now() < deadline && tamperModels.some((model) => model.provider === "refuseless" || model.provider === "openai")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        tamperModels = await mismatch.availableModels();
      }
      assert.equal(tamperModels.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "tampered profile exposed direct providers");
      const blocked = await mismatch.prompt("tampered destination probe");
      assert.equal(blocked.response.success, true);
      assert.equal(blocked.response.data?.disposition, "handled");
      assert.match(blocked.notifications.at(-1)?.message ?? "", /does not match the corporate mode marker/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Repair the corporate Gateway profile with install\.sh/);
      const status = await mismatch.prompt("/gateway status");
      assert.match(status.notifications.at(-1)?.message ?? "", /does not match the corporate mode marker/);
      assert.equal(directRequests(markMismatch).length, 0, "tampered corporate destination reached a direct provider");
      assert.equal(fs.existsSync(tamperMarkerFile), true);
    } finally {
      await mismatch.close();
    }
    guard.assertNoViolations();
  }

  console.log("gateway default profile real PI: direct providers keep working without a corporate profile");
  {
    assert.equal(fs.existsSync(path.join(defaultAgentDir, "gateway", "corporate-profile.json")), false);
    const mark = originServer.requests.length;
    const directRpc = createRpcSession({
      targetAgentDir: defaultAgentDir,
      sessionId: "default-direct",
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "default-direct",
    });
    try {
      const models = await directRpc.availableModels();
      assert.ok(models.some((model) => model.provider === "refuseless" && model.id === DIRECT_MODEL_ID), "default mode hid the configured direct provider");
      const { start } = await directRpc.promptAndSettle("default direct probe", 30_000);
      const direct = directRequests(mark);
      assert.equal(direct.length >= 1, true, "default mode did not use the configured direct provider");
      assert.equal(direct.at(-1).authorization, `Bearer ${LOCAL_REFUSELESS_KEY}`);
      const messages = assistantEnds(directRpc, start);
      assert.ok(messages.length >= 1);
      assert.equal(messages.at(-1).provider, "refuseless");
      const help = await directRpc.prompt("/gateway help");
      assert.match(help.notifications.at(-1)?.message ?? "", /\/gateway login/);
      assert.equal(fs.readFileSync(path.join(defaultAgentDir, "auth.json"), "utf8"), defaultAuthBefore);
      assert.equal(fs.readFileSync(path.join(defaultAgentDir, "models.json"), "utf8"), defaultModelsBefore);
    } finally {
      await directRpc.close();
    }
    guard.assertNoViolations();
  }

  console.log("gateway incompatible PI host fails with repair guidance without breaking the direct profile");
  {
    const mark = originServer.requests.length;
    const incompatible = createRpcSession({
      targetAgentDir: defaultAgentDir,
      sessionId: "incompatible-host",
      env: piEnv(defaultAgentDir, { PI_GATEWAY_TEST_HOST_VERSION: "2.0.0" }),
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "incompatible-host",
    });
    try {
      const warning = await incompatible.waitFor(
        (record) => record.type === "extension_ui_request" && record.method === "notify" && /Gateway connector is incompatible/.test(record.message ?? ""),
        { timeoutMs: 15_000, waitLabel: "incompatibility guidance" },
      );
      assert.match(warning.record.message, /Gateway connector is incompatible with PI @earendil-works\/pi-coding-agent 2\.0\.0/);
      assert.match(warning.record.message, /Repair: run install\.sh \(or install\.ps1 on Windows\) to restore the compatible PI version, then \/reload/);
      assert.match(warning.record.message, /Direct providers remain available without the Gateway connector/);
      const commands = await incompatible.request({ type: "get_commands" });
      assert.equal((commands.data?.commands ?? []).some((command) => command.name === "gateway"), false, "incompatible connector registered commands");
      const { start } = await incompatible.promptAndSettle("incompatible direct probe", 30_000);
      const direct = directRequests(mark);
      assert.equal(direct.length >= 1, true, "incompatible connector broke the direct profile");
      assert.equal(direct.at(-1).authorization, `Bearer ${LOCAL_REFUSELESS_KEY}`);
      const messages = assistantEnds(incompatible, start);
      assert.equal(messages.at(-1).provider, "refuseless");
      assert.equal(fs.readFileSync(path.join(defaultAgentDir, "auth.json"), "utf8"), defaultAuthBefore);
    } finally {
      await incompatible.close();
    }
    guard.assertNoViolations();
  }

  console.log("gateway corporate profile real PI: incompatible PI host fails closed");
  {
    const mark = originServer.requests.length;
    const incompatible = createRpcSession({
      targetAgentDir: agentDir,
      sessionId: "corp-session-incompatible",
      env: piEnv(agentDir, { PI_GATEWAY_TEST_HOST_VERSION: "2.0.0" }),
      flags: [...noToolsFlags, "--model", `refuseless/${DIRECT_MODEL_ID}`],
      label: "corp-incompatible-host",
    });
    let closed;
    try {
      const warning = await incompatible.waitFor(
        (record) => record.type === "extension_ui_request" && record.method === "notify"
          && /Gateway connector is incompatible/.test(record.message ?? "")
          && /corporate Gateway profile is configured/.test(record.message ?? ""),
        { timeoutMs: 15_000, waitLabel: "corporate incompatibility guidance" },
      );
      assert.match(warning.record.message, /direct providers stay blocked/i);
      assert.match(warning.record.message, /Repair: run install\.sh/);
      assert.match(warning.record.message, /--clear-gateway-profile/);
      assert.match(warning.record.message, /interactive authorization/);
      const deadline = Date.now() + 5_000;
      let incompatibleModels = await incompatible.availableModels();
      while (Date.now() < deadline && incompatibleModels.some((model) => model.provider === "refuseless" || model.provider === "openai")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        incompatibleModels = await incompatible.availableModels();
      }
      assert.equal(incompatibleModels.some((model) => model.provider === "refuseless" || model.provider === "openai"), false, "incompatible corporate host exposed direct providers");
      const commands = await incompatible.request({ type: "get_commands" });
      assert.equal((commands.data?.commands ?? []).some((command) => command.name === "gateway"), false, "incompatible corporate host registered the gateway command");
      const rejectedDirect = await incompatible.request({ type: "set_model", provider: "refuseless", modelId: DIRECT_MODEL_ID });
      assert.equal(rejectedDirect.success, false, "incompatible corporate host allowed a direct model selection");
      const blocked = await incompatible.prompt("incompatible corporate direct probe");
      assert.equal(blocked.response.success, true);
      assert.equal(blocked.response.data?.disposition, "handled", "incompatible corporate host allowed a direct prompt");
      assert.match(blocked.notifications.at(-1)?.message ?? "", /Gateway connector is incompatible/);
      assert.match(blocked.notifications.at(-1)?.message ?? "", /--clear-gateway-profile/);
      assert.equal(directRequests(mark).length, 0, "incompatible corporate host reached a direct provider");
      closed = await incompatible.close();
      assert.match(closed.stderrText, /Gateway connector error:/);
      assert.match(closed.stderrText, /corporate Gateway profile is configured/);
      assert.match(closed.stderrText, /Repair: run install\.sh/);
    } finally {
      if (incompatible.child.exitCode === null) await incompatible.close().catch(() => undefined);
    }
    guard.assertNoViolations();
  }

  assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), authBefore);
  assert.equal(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"), modelsBefore);
  assert.equal(fs.readFileSync(path.join(defaultAgentDir, "auth.json"), "utf8"), defaultAuthBefore);
  assert.equal(fs.readFileSync(path.join(defaultAgentDir, "models.json"), "utf8"), defaultModelsBefore);
  assert.equal(fs.readFileSync(corpProfileFile, "utf8"), profileBefore, "the operator corporate profile changed during the run");
  assert.equal(fs.readFileSync(corpMarkerFile, "utf8"), markerBefore, "the corporate mode marker changed during the run");
  assert.equal(fs.existsSync(path.join(defaultAgentDir, "gateway", "corporate-profile.json")), false);
  assert.equal(fs.existsSync(path.join(sandbox, "home", ".pi")), false, "the suite touched ~/.pi");
  for (const entry of transcripts) {
    const text = entry.transcript ?? `${entry.stdout ?? ""}\n${entry.stderr ?? ""}`;
    assertNoSecrets(text, `transcript ${entry.label ?? "unknown"}`);
  }
  for (const record of originServer.requests) {
    assert.match(record.authorization ?? "", /^Bearer synthetic-/, `unexpected authorization on ${record.url}`);
    assert.notEqual(record.authorization, `Bearer ${ORIGIN_KEY_SENTINEL}`, "a personal OpenAI credential reached the synthetic origin");
  }
  for (const file of listFiles(path.join(agentDir, "sessions"))) {
    assertNoSecrets(fs.readFileSync(file, "utf8"), `session file ${path.basename(file)}`);
  }
  guard.assertNoViolations();
  console.log("gateway corporate profile TUI/RPC smoke: PASS");
} finally {
  originServer.setIntercept(undefined);
  await originServer.close();
  for (const child of processes) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}
