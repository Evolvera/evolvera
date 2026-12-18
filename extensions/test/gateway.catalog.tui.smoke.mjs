import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  cleanEnvironment,
  establishIsolation,
  networkGuardEnvironment,
  sandboxRoot,
} from "./lib/isolated-test.mjs";
import { loadJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import {
  assertGatewaySettingsUnchanged,
  createTestCertificate,
  listFiles,
  markGatewaySettingsSnapshot,
  readVaultStore,
  seedSyntheticSession,
  startSimulatorOrigin,
} from "./lib/gateway-harness.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const ptyDriverPath = path.join(repoRoot, "extensions/test/lib/pty-session.py");
const vaultExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts");
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const { createJiti } = await loadJiti(import.meta.url);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { projectGatewayCatalog, GATEWAY_CATALOG_COMPATIBILITY } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));

const tokenA = "synthetic-catalog-device-token-a";
const tokenB = "synthetic-catalog-device-token-b";
const tokenC = "synthetic-catalog-device-token-c";
const originKeySentinel = "synthetic-origin-key-sentinel";
const directKeySentinel = "synthetic-direct-installed-key";
const SECRETS = [tokenA, tokenB, tokenC, originKeySentinel, directKeySentinel];

function redact(value) {
  let output = String(value);
  for (const secret of SECRETS) output = output.split(secret).join("[redacted]");
  return output;
}

function assertNoSecrets(value, context) {
  for (const secret of SECRETS) assert.equal(value.includes(secret), false, `${context} contains a synthetic secret`);
}

const commonFlags = [
  "--offline", "--model", "openai/gpt-4o-mini",
  "--no-mcp", "--no-tools", "--no-skills", "--no-context-files", "--no-prompt-templates",
];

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
const routeClaudeB = {
  route_id: "route-anthropic-b1", provider: "anthropic", model: "claude-sonnet-5-5", name: "Claude Sonnet 5.5",
  operation: "messages", context: 200000, max_output: 8192, input: ["text"], efforts: ["low", "medium"], fast: false, persistent: false,
};
const routeCursorC = {
  route_id: "route-cursor-c1", provider: "cursor", model: "cloud-agent", name: "Cloud Agent", operation: "agent",
  context: 128000, max_output: 8000, input: ["text"], efforts: [], fast: false, persistent: false,
};

const ID_A_DIRECT = "anthropic/messages/route-anthropic-a1";
const ID_A_OPENROUTER = "openrouter/chat-completions/route-openrouter-o1";
const ID_A_OPENAI = "openai/responses/route-openai-r1";
const ID_A_IMAGE = "openai/image/route-openai-img";
const ID_A_AGENT = "cursor/agent/route-cursor-agent";
const ID_B_DIRECT = "anthropic/messages/route-anthropic-b1";
const ID_C_AGENT = "cursor/agent/route-cursor-c1";

const accounts = [
  {
    credential: tokenA,
    profile: { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" },
    providers: providersA,
    routes: routesA,
    revision: "rev-a1",
  },
  {
    credential: tokenB,
    profile: { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" },
    providers: [{ id: "anthropic", health: "healthy", operations: ["messages"] }],
    routes: [routeClaudeB],
    revision: "rev-b1",
  },
  {
    credential: tokenC,
    profile: { issuer: "synthetic-issuer", identity: "carla@example.invalid", organization: "org-c", device: "device-c" },
    providers: [{ id: "cursor", health: "healthy", operations: ["agent"] }],
    routes: [routeCursorC],
    revision: "rev-c1",
  },
];
const simulator = createGatewaySimulator({ accounts, pageSize: 2 });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
for (const session of ["catalog-session-a", "catalog-session-a2", "catalog-session-c", "catalog-session-switch"]) {
  seedSyntheticSession(sandbox, session);
}
fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: originKeySentinel } }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "models.json"), `${JSON.stringify({
  providers: {
    "direct-installed": {
      baseUrl: "https://direct.synthetic.invalid/v1",
      api: "openai-completions",
      apiKey: directKeySentinel,
      models: [{
        id: "direct-chat",
        name: "Direct Chat",
        reasoning: false,
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64000,
        maxTokens: 4096,
      }],
    },
  },
}, null, 2)}\n`);
const seededAuth = fs.readFileSync(path.join(agentDir, "auth.json"), "utf8");
const seededModels = fs.readFileSync(path.join(agentDir, "models.json"), "utf8");
const guard = networkGuardEnvironment(sandbox);

function piEnv(overrides = {}) {
  return {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    PI_GATEWAY_URL: origin,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultFile,
    ...guard.env,
    ...overrides,
  };
}

function runProcess(command, args, { env, input, timeoutMs = 60_000 } = {}) {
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

const originOutputs = [];
const transcripts = [];
let tuiCounter = 0;

function createRpcSession({ args = [], env, label }) {
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...commonFlags, "--extension", vaultExtensionPath, ...args], {
    cwd: sandbox,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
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
  function request(payload, timeoutMs = 15_000) {
    const id = payload.id ?? `synthetic-request-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label}: RPC ${payload.type} timed out. ${redact(stderrText.slice(-1000))}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }
  async function prompt(message, timeoutMs = 20_000) {
    const start = records.length;
    const response = await request({ type: "prompt", message }, timeoutMs);
    const emitted = records.slice(start).filter((record) => record.type === "extension_ui_request");
    return {
      response,
      notifications: emitted.filter((record) => record.method === "notify"),
      dialogs: emitted.filter((record) => ["select", "confirm", "input", "editor"].includes(record.method)),
    };
  }
  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3_000);
      await exited;
      clearTimeout(killTimer);
    }
    originOutputs.push({ label, stdout: stdoutText, stderr: stderrText });
    assertNoSecrets(stdoutText, `${label} RPC stdout`);
    assertNoSecrets(stderrText, `${label} RPC stderr`);
    return { stdoutText, stderrText, records };
  }
  return { request, prompt, close, get records() { return records; } };
}

function startupSteps(extra = []) {
  return [
    { waitFor: "Press ctrl+o to show full startup help", timeoutMs: 20_000 },
    { sleepMs: 150 },
    ...extra,
    { send: "\u0004" },
  ];
}

function destinationLabel() {
  const url = new URL(origin);
  return `${url.hostname}:${url.port || "443"}`;
}

function destinationConfirmSteps() {
  return [
    { waitFor: "Confirm Gateway destination?", timeoutMs: 8_000 },
    { waitFor: `Send the device credential over HTTPS to ${destinationLabel()}?`, timeoutMs: 4_000 },
    { send: "\r", pauseMs: 300 },
  ];
}

function loginSteps(token, { ephemeral = false, switchConfirm = false } = {}) {
  const steps = [
    { send: ephemeral ? "/gateway login --ephemeral\r" : "/gateway login\r" },
    ...destinationConfirmSteps(),
    { waitFor: "Gateway device credential", timeoutMs: 8_000 },
    { send: token, pauseMs: 350 },
    { waitFor: "•", timeoutMs: 4_000 },
    { send: "\r", pauseMs: 250 },
  ];
  if (switchConfirm) {
    steps.push({ waitFor: "Switch Gateway profile?", timeoutMs: 5_000 });
    steps.push({ send: "\r", pauseMs: 300 });
  }
  if (ephemeral) {
    steps.push({ waitFor: "Use an ephemeral Gateway session?", timeoutMs: 5_000 });
    steps.push({ send: "\r", pauseMs: 300 });
  }
  return steps;
}

async function runTui({ args = [], env, steps, label }) {
  const transcriptPath = path.join(sandbox, `catalog-tui-${++tuiCounter}-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...commonFlags, "--extension", vaultExtensionPath, ...args],
    cwd: sandbox,
    env,
    transcript: transcriptPath,
    steps,
    exitTimeoutMs: 6_000,
  };
  const driver = await runProcess("python3", [ptyDriverPath], {
    env: cleanEnvironment(sandbox),
    input: JSON.stringify(config),
    timeoutMs: 70_000,
  });
  const transcript = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
  transcripts.push({ label, transcript });
  let result;
  try { result = JSON.parse(driver.stdout.trim()); } catch { result = { ok: false, exitCode: driver.code, error: `invalid driver output: ${redact(driver.stdout.slice(-500))}` }; }
  if (!result.ok || result.exitCode !== 0) {
    throw new Error(`${label} TUI failed: ${result.error ?? `exit ${result.exitCode}`}\n${redact(transcript.slice(-2500))}`);
  }
  return { transcript, result };
}

async function availableModels(rpc) {
  const response = await rpc.request({ type: "get_available_models" });
  assert.equal(response.success, true, JSON.stringify(response).slice(0, 400));
  return response.data.models;
}

function gatewayModels(models) {
  return models.filter((model) => model.provider === "gateway");
}

function modelSignature(model) {
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: model.baseUrl,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: [...model.input],
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap ?? null,
    physicalModel: model.route?.model ?? null,
    routeId: model.route?.route_id ?? null,
    providerOrigin: model.route?.provider ?? null,
    operation: model.route?.operation ?? null,
  };
}

function expectNewOriginRequests(start, expected) {
  const records = originServer.requests.slice(start);
  assert.deepEqual(records.map((record) => record.url), expected.map((entry) => entry.path));
  records.forEach((record, index) => {
    assert.equal(record.authorization, `Bearer ${expected[index].auth}`);
    assert.notEqual(record.authorization, `Bearer ${originKeySentinel}`);
    assert.notEqual(record.authorization, `Bearer ${directKeySentinel}`);
  });
  return records;
}

function authorizedListing(credential) {
  const catalog = simulator.catalog(credential);
  const projection = projectGatewayCatalog(catalog.routes, { origin });
  return {
    chat: projection.models.map((model) => model.id).sort(),
    excluded: projection.excluded,
    routes: catalog.routes.map((route) => route.route_id),
  };
}

function expectOriginFlow(start, expected) {
  const records = originServer.requests.slice(start);
  assert.equal(records.length, expected.length, `origin request count mismatch: ${records.map((record) => record.url).join(", ")}`);
  records.forEach((record, index) => {
    const entry = expected[index];
    if (entry.cursor) assert.equal(record.url.startsWith(entry.path), true, `expected cursor page ${entry.path}, got ${record.url}`);
    else assert.equal(record.url, entry.path);
    assert.equal(record.authorization, `Bearer ${entry.auth}`);
    assert.notEqual(record.authorization, `Bearer ${originKeySentinel}`);
    assert.notEqual(record.authorization, `Bearer ${directKeySentinel}`);
  });
  return records;
}

try {
  const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);

  console.log("gateway catalog TUI/RPC smoke: TUI login and /model listing");
  let start = originServer.requests.length;
  const tuiA = await runTui({
    args: ["--session-id", "catalog-session-a"],
    env: piEnv(),
    label: "catalog-login-a",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog unchanged", timeoutMs: 8_000 },
      { send: "/model\r" },
      { waitFor: ID_A_DIRECT, timeoutMs: 8_000 },
      { waitFor: ID_A_OPENROUTER, timeoutMs: 4_000 },
      { waitFor: ID_A_OPENAI, timeoutMs: 4_000 },
      { send: "\u001b", pauseMs: 300 },
    ]),
  });
  assert.equal(tuiA.transcript.includes(tokenA), false);
  assert.match(tuiA.transcript, /Claude Sonnet 5\.5/);
  assert.match(tuiA.transcript, /GPT-6\.3 Astra/);
  assert.equal(tuiA.transcript.includes(ID_A_IMAGE), false, "image operation appeared in the chat selector");
  assert.equal(tuiA.transcript.includes(ID_A_AGENT), false, "agent-only origin appeared as generic chat");
  const authorizedA = authorizedListing(tokenA);
  assert.deepEqual(authorizedA.chat, [ID_A_DIRECT, ID_A_OPENAI, ID_A_OPENROUTER].sort());
  for (const id of authorizedA.chat) assert.equal(tuiA.transcript.includes(id), true, `/model omitted authorized route ${id}`);
  assert.deepEqual(authorizedA.excluded.map((entry) => entry.route_id).sort(), ["route-cursor-agent", "route-openai-img"]);
  assert.equal(authorizedA.excluded.every((entry) => Object.values(GATEWAY_CATALOG_COMPATIBILITY.excludedOperations).includes(entry.reason) || entry.reason.length > 0), true);
  assert.deepEqual(authorizedA.routes.includes("route-cursor-agent"), true);
  assert.deepEqual(authorizedA.routes.includes("route-openai-img"), true);
  assert.equal(authorizedA.chat.includes(ID_A_AGENT), false);
  assert.equal(authorizedA.chat.includes(ID_A_IMAGE), false);
  const tuiRecords = expectOriginFlow(start, [
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
  ]);
  assert.ok(tuiRecords[6].ifNoneMatch, "refresh did not send a private ETag");
  assert.equal(tuiRecords[6].status, 304);
  assert.ok(tuiRecords[7].ifNoneMatch, "refresh did not send a private ETag for models");
  assert.equal(tuiRecords[7].status, 304);
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: RPC resume and authorized listing");
  start = originServer.requests.length;
  const rpcA = createRpcSession({ args: ["--session-id", "catalog-session-a"], env: piEnv(), label: "catalog-rpc-a" });
  const resumeState = await rpcA.request({ type: "get_state" });
  assert.equal(resumeState.data.sessionId, "catalog-session-a");
  assert.equal(resumeState.data.messageCount, 1);
  const statusA = await rpcA.prompt("/gateway status");
  assert.match(statusA.notifications.at(-1).message, /providers: anthropic, openrouter, openai, cursor/);
  expectOriginFlow(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
  ]);
  const modelsA1 = await availableModels(rpcA);
  const gatewayA1 = gatewayModels(modelsA1);
  assert.deepEqual(gatewayA1.map((model) => model.id).sort(), authorizedA.chat, "PI listing did not match the authorized Gateway list");
  const directModel = gatewayA1.find((model) => model.id === ID_A_DIRECT);
  assert.equal(directModel.name, "Claude Sonnet 5.5");
  assert.equal(directModel.api, "anthropic-messages");
  assert.equal(directModel.provider, "gateway");
  assert.equal(directModel.baseUrl, origin);
  assert.equal(directModel.contextWindow, 200000);
  assert.equal(directModel.maxTokens, 8192);
  assert.deepEqual(directModel.input, ["text", "image"]);
  assert.equal(directModel.reasoning, true);
  assert.deepEqual(directModel.thinkingLevelMap, { off: "off", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
  assert.deepEqual(directModel.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(directModel.route.model, "claude-sonnet-5-5");
  assert.equal(directModel.route.provider, "anthropic");
  assert.equal(directModel.route.operation, "messages");
  const openrouterModel = gatewayA1.find((model) => model.id === ID_A_OPENROUTER);
  assert.equal(openrouterModel.name, "Claude Sonnet 5.5");
  assert.equal(openrouterModel.api, "openai-completions");
  assert.equal(openrouterModel.route.model, "anthropic/claude-sonnet-5-5");
  assert.equal(openrouterModel.route.fast, true);
  assert.equal(openrouterModel.thinkingLevelMap.minimal, "minimal");
  assert.equal(openrouterModel.thinkingLevelMap.xhigh, null);
  const openaiModel = gatewayA1.find((model) => model.id === ID_A_OPENAI);
  assert.equal(openaiModel.api, "openai-responses");
  assert.equal(openaiModel.route.model, "gpt-6.3-astra");
  assert.equal(openaiModel.route.persistent, true);
  assert.equal(modelsA1.some((model) => model.id === ID_A_IMAGE || model.id === ID_A_AGENT), false, "non-chat operation appeared in the authorized chat listing");
  assert.equal(modelsA1.some((model) => model.provider === "openai" && model.id === "gpt-4o-mini"), true, "direct openai model disappeared");
  const directInstalled = modelsA1.find((model) => model.provider === "direct-installed" && model.id === "direct-chat");
  assert.ok(directInstalled, "previously installed direct provider model disappeared");
  assert.equal(directInstalled.name, "Direct Chat");
  assert.equal(directInstalled.contextWindow, 64000);
  assert.equal(directInstalled.maxTokens, 4096);

  const beforeSelect = originServer.requests.length;
  const setModel = await rpcA.request({ type: "set_model", provider: "gateway", modelId: ID_A_DIRECT });
  assert.equal(setModel.success, true);
  assert.equal(setModel.data.provider, "gateway");
  assert.equal(setModel.data.id, ID_A_DIRECT);
  const afterSelectState = await rpcA.request({ type: "get_state" });
  assert.equal(afterSelectState.data.model.provider, "gateway");
  assert.equal(afterSelectState.data.model.id, ID_A_DIRECT);
  assert.equal(originServer.requests.length, beforeSelect, "selecting a gateway model sent a network request");
  const agentSelect = await rpcA.request({ type: "set_model", provider: "gateway", modelId: ID_A_AGENT });
  assert.equal(agentSelect.success, false, "agent-only route was selectable");
  const imageSelect = await rpcA.request({ type: "set_model", provider: "gateway", modelId: ID_A_IMAGE });
  assert.equal(imageSelect.success, false, "image route was selectable as chat");
  assert.equal(originServer.requests.length, beforeSelect, "rejected selection sent a network request");

  console.log("gateway catalog TUI/RPC smoke: listing in a second session matches");
  start = originServer.requests.length;
  const tuiA2 = await runTui({
    args: ["--session-id", "catalog-session-a2"],
    env: piEnv(),
    label: "catalog-login-a2",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
    ]),
  });
  assert.equal(tuiA2.transcript.includes(tokenA), false);
  expectOriginFlow(start, [
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
  ]);
  start = originServer.requests.length;
  const rpcA2 = createRpcSession({ args: ["--session-id", "catalog-session-a2"], env: piEnv(), label: "catalog-rpc-a2" });
  const statusA2 = await rpcA2.prompt("/gateway status");
  assert.match(statusA2.notifications.at(-1).message, /providers: anthropic, openrouter, openai, cursor/);
  const modelsA2 = await availableModels(rpcA2);
  assert.deepEqual(
    gatewayModels(modelsA2).map(modelSignature).sort((left, right) => left.id.localeCompare(right.id)),
    gatewayModels(modelsA1).map(modelSignature).sort((left, right) => left.id.localeCompare(right.id)),
    "two sessions listed different authorized catalogs",
  );
  assert.equal(modelsA2.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true);
  await rpcA2.close();
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: revision update and removed model");
  const refuselessProvider = { id: "refuseless", health: "healthy", operations: ["chat-completions"] };
  const providersA2 = [...providersA, refuselessProvider];
  const routeRefuselessNew = {
    route_id: "route-refuseless-n1", provider: "refuseless", model: "kimi-k3.1-pro-abliterated", name: "Kimi K3.1 Pro Abliterated",
    operation: "chat-completions", context: 256000, max_output: 32000, input: ["text"], efforts: ["low", "medium"], fast: false, persistent: false,
  };
  const ID_A_REFUSELESS = "refuseless/chat-completions/route-refuseless-n1";
  simulator.setCatalog(tokenA, { revision: "rev-a2", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, routeOpenAi, routeRefuselessNew] });
  start = originServer.requests.length;
  const refreshA2 = await rpcA.prompt("/gateway refresh");
  assert.match(refreshA2.notifications.at(-1).message, /Gateway catalog refreshed \(revision rev-a2, 4 model\(s\)\)/);
  expectOriginFlow(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
  ]);
  const modelsA2Revision = await availableModels(rpcA);
  const idsA2 = gatewayModels(modelsA2Revision).map((model) => model.id).sort();
  assert.deepEqual(idsA2, [ID_A_DIRECT, ID_A_OPENAI, ID_A_OPENROUTER, ID_A_REFUSELESS].sort());
  assert.equal(gatewayModels(modelsA2Revision).find((model) => model.id === ID_A_DIRECT).name, "Claude Sonnet 5.5");
  assert.equal(gatewayModels(modelsA2Revision).find((model) => model.id === ID_A_REFUSELESS).route.model, "kimi-k3.1-pro-abliterated");
  assert.equal(gatewayModels(modelsA2Revision).find((model) => model.id === ID_A_REFUSELESS).reasoning, true);
  assert.equal(originServer.requests.slice(start).some((record) => record.url.startsWith("/v1/inference")), false);

  // Repeated refresh answers 304, keeps identity and never duplicates records.
  start = originServer.requests.length;
  const repeatRefresh = await rpcA.prompt("/gateway refresh");
  assert.match(repeatRefresh.notifications.at(-1).message, /Gateway catalog unchanged \(revision rev-a2, 4 model\(s\)\)/);
  const repeatRecords = expectOriginFlow(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
  ]);
  assert.ok(repeatRecords[0].ifNoneMatch && repeatRecords[0].status === 304);
  assert.ok(repeatRecords[1].ifNoneMatch && repeatRecords[1].status === 304);
  const modelsRepeated = await availableModels(rpcA);
  assert.deepEqual(gatewayModels(modelsRepeated).map((model) => model.id).sort(), idsA2, "repeated refresh duplicated or changed routes");

  // Removing a model in a new revision removes it from the selector; surviving routes keep stable identity.
  simulator.setCatalog(tokenA, { revision: "rev-a3", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, routeRefuselessNew] });
  start = originServer.requests.length;
  const refreshA3 = await rpcA.prompt("/gateway refresh");
  assert.match(refreshA3.notifications.at(-1).message, /Gateway catalog refreshed \(revision rev-a3, 3 model\(s\)\)/);
  const modelsRemoved = await availableModels(rpcA);
  const idsA3 = gatewayModels(modelsRemoved).map((model) => model.id).sort();
  assert.deepEqual(idsA3, [ID_A_DIRECT, ID_A_OPENROUTER, ID_A_REFUSELESS].sort());
  assert.equal(idsA3.includes(ID_A_OPENAI), false, "removed model remained selectable");
  const stableDirect = gatewayModels(modelsRemoved).find((model) => model.id === ID_A_DIRECT);
  assert.equal(stableDirect.id, ID_A_DIRECT);
  assert.equal(stableDirect.route.route_id, routeClaudeDirect.route_id);
  const selectRemoved = await rpcA.request({ type: "set_model", provider: "gateway", modelId: ID_A_OPENAI });
  assert.equal(selectRemoved.success, false, "removed model was still selectable");
  const selectStable = await rpcA.request({ type: "set_model", provider: "gateway", modelId: ID_A_DIRECT });
  assert.equal(selectStable.success, true);
  assert.equal(originServer.requests.slice(start).some((record) => record.url.startsWith("/v1/inference")), false);
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: missing page keeps the valid snapshot");
  const extraOpenAi = { ...routeOpenAi, route_id: "route-openai-r2", model: "gpt-6.2-sol", name: "GPT-6.2 Sol" };
  simulator.setCatalog(tokenA, { revision: "rev-a4", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, routeRefuselessNew, extraOpenAi] });
  originServer.setIntercept((record) => record.url.startsWith("/v1/models?cursor=")
    ? { status: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "upstream_error", message: "synthetic page failure", retryable: true } }) }
    : undefined);
  start = originServer.requests.length;
  const failedRefresh = await rpcA.prompt("/gateway refresh");
  assert.match(failedRefresh.notifications.at(-1).message, /Gateway request failed with HTTP 500/);
  assert.equal(failedRefresh.notifications.at(-1).message.includes("synthetic page failure"), false);
  const modelsAfterPageError = await availableModels(rpcA);
  assert.deepEqual(gatewayModels(modelsAfterPageError).map((model) => model.id).sort(), idsA3, "page failure erased or mixed the valid snapshot");
  assert.equal(gatewayModels(modelsAfterPageError).some((model) => model.id === "openai/responses/route-openai-r2"), false);
  originServer.clearIntercept();
  start = originServer.requests.length;
  const recoveredRefresh = await rpcA.prompt("/gateway refresh");
  assert.match(recoveredRefresh.notifications.at(-1).message, /Gateway catalog refreshed \(revision rev-a4, 4 model\(s\)\)/);
  const modelsRecovered = await availableModels(rpcA);
  assert.deepEqual(gatewayModels(modelsRecovered).map((model) => model.id).sort(), [ID_A_DIRECT, ID_A_OPENROUTER, ID_A_REFUSELESS, "openai/responses/route-openai-r2"].sort());
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: late response after logout does not reappear");
  simulator.setCatalog(tokenA, { revision: "rev-a5", providers: providersA2, routes: [routeClaudeDirect, routeClaudeOpenRouter, routeRefuselessNew, extraOpenAi, { ...routeOpenAi, route_id: "route-openai-r3", model: "gpt-6.1-terra", name: "GPT-6.1 Terra" }] });
  let releaseLate;
  const lateGate = new Promise((resolve) => { releaseLate = resolve; });
  let held = false;
  let resolveHeld;
  const heldPromise = new Promise((resolve) => { resolveHeld = resolve; });
  originServer.setIntercept(async (record) => {
    if (!held && record.url === "/v1/models") {
      held = true;
      resolveHeld();
      await lateGate;
      return { status: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "unavailable", message: "synthetic late response", retryable: true } }) };
    }
    return undefined;
  });
  const pendingRefresh = rpcA.prompt("/gateway refresh", 30_000);
  await heldPromise;
  const logoutLate = await rpcA.prompt("/gateway logout");
  assert.match(logoutLate.notifications.at(-1).message, /Gateway disconnected from this PI session; the device credential was not revoked/);
  const afterLogoutModels = await availableModels(rpcA);
  assert.equal(gatewayModels(afterLogoutModels).length, 0, "logout kept gateway models");
  const afterLogoutStatus = await rpcA.prompt("/gateway status");
  assert.match(afterLogoutStatus.notifications.at(-1).message, /Configure a Gateway device credential/);
  const requestsAfterLogout = originServer.requests.length;
  releaseLate();
  await pendingRefresh.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const lateModels = await availableModels(rpcA);
  assert.equal(gatewayModels(lateModels).length, 0, "late response reappeared after logout");
  const lateStatus = await rpcA.prompt("/gateway status");
  assert.match(lateStatus.notifications.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(originServer.requests.length, requestsAfterLogout, "logout or late settle sent another network request");
  assert.equal(lateModels.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true, "logout removed direct providers");
  originServer.clearIntercept();
  await rpcA.close();
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: profile switch keeps ETags and catalogs separate");
  start = originServer.requests.length;
  const tuiSwitchA = await runTui({
    args: ["--session-id", "catalog-session-switch"],
    env: piEnv(),
    label: "catalog-switch-login-a",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
    ]),
  });
  assert.equal(tuiSwitchA.transcript.includes(tokenA), false);
  expectOriginFlow(start, [
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
  ]);
  start = originServer.requests.length;
  const tuiSwitchB = await runTui({
    args: ["--session-id", "catalog-session-switch"],
    env: piEnv(),
    label: "catalog-switch-login-b",
    steps: startupSteps([
      ...loginSteps(tokenB, { switchConfirm: true }),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "b***@example.invalid", timeoutMs: 4_000 },
    ]),
  });
  assert.equal(tuiSwitchB.transcript.includes(tokenB), false);
  const switchMarker = "Switch Gateway profile?";
  const switchIndex = tuiSwitchB.transcript.lastIndexOf(switchMarker);
  assert.equal(switchIndex >= 0, true);
  const afterSwitch = tuiSwitchB.transcript.slice(switchIndex);
  assert.equal(afterSwitch.includes("a***"), false, "switched window exposed the previous identity");
  assert.equal(afterSwitch.includes(ID_A_DIRECT), false);
  assert.equal(afterSwitch.includes("openai/responses/route-openai-r1"), false);
  const switchRecords = expectOriginFlow(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/providers?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/models?cursor=", cursor: true, auth: tokenA },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/models", auth: tokenB },
  ]);
  assert.equal(switchRecords.slice(6).every((record) => record.ifNoneMatch === null), true, "another person's ETag was reused after switching");
  const aPageResponse = await simulator.fetch("https://gateway.synthetic.invalid/v1/models", {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  const aEtag = aPageResponse.headers.get("etag");
  assert.ok(aEtag);
  const crossPersonResponse = await simulator.fetch("https://gateway.synthetic.invalid/v1/models", {
    headers: { authorization: `Bearer ${tokenB}`, "if-none-match": aEtag },
  });
  assert.equal(crossPersonResponse.status, 200, "another person's ETag produced 304");
  const crossPersonBody = await crossPersonResponse.json();
  assert.deepEqual(crossPersonBody.items.map((route) => route.route_id), ["route-anthropic-b1"]);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const rpcB = createRpcSession({ args: ["--session-id", "catalog-session-switch"], env: piEnv(), label: "catalog-rpc-b" });
  const statusB = await rpcB.prompt("/gateway status");
  assert.match(statusB.notifications.at(-1).message, /b\*\*\*@example\.invalid/);
  assert.equal(statusB.notifications.at(-1).message.includes("a***"), false);
  expectOriginFlow(start, [
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/models", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
  ]);
  const modelsB = await availableModels(rpcB);
  assert.deepEqual(gatewayModels(modelsB).map((model) => model.id), [ID_B_DIRECT]);
  assert.notEqual(ID_B_DIRECT, ID_A_DIRECT);
  assert.equal(gatewayModels(modelsB)[0].name, "Claude Sonnet 5.5");
  assert.equal(gatewayModels(modelsB)[0].route.model, "claude-sonnet-5-5");
  assert.equal(modelsB.some((model) => model.id === ID_A_DIRECT || model.id === ID_A_OPENROUTER || model.id === ID_A_OPENAI), false, "profile switch mixed the previous catalog");
  assert.equal(modelsB.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true);

  console.log("gateway catalog TUI/RPC smoke: agent-only origin is not listed as chat");
  start = originServer.requests.length;
  const tuiC = await runTui({
    args: ["--session-id", "catalog-session-c"],
    env: piEnv(),
    label: "catalog-login-c",
    steps: startupSteps([
      ...loginSteps(tokenC),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "c***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog unchanged (revision rev-c1, 0 model(s))", timeoutMs: 8_000 },
      { send: "/model\r" },
      { waitFor: "direct-chat", timeoutMs: 8_000 },
      { send: "\u001b", pauseMs: 300 },
    ]),
  });
  assert.equal(tuiC.transcript.includes(tokenC), false);
  assert.equal(tuiC.transcript.includes(ID_C_AGENT), false, "agent-only origin appeared as generic chat");
  assert.equal(tuiC.transcript.includes("Cloud Agent"), false);
  expectOriginFlow(start, [
    { path: "/v1/me", auth: tokenC },
    { path: "/v1/providers", auth: tokenC },
    { path: "/v1/models", auth: tokenC },
    { path: "/v1/providers", auth: tokenC },
    { path: "/v1/models", auth: tokenC },
  ]);
  start = originServer.requests.length;
  const rpcC = createRpcSession({ args: ["--session-id", "catalog-session-c"], env: piEnv(), label: "catalog-rpc-c" });
  const statusC = await rpcC.prompt("/gateway status");
  assert.match(statusC.notifications.at(-1).message, /providers: cursor/);
  const modelsC = await availableModels(rpcC);
  assert.equal(gatewayModels(modelsC).length, 0, "agent-only origin produced chat models");
  assert.deepEqual(authorizedListing(tokenC).chat, [], "agent-only authorized list should have no chat models");
  assert.equal(authorizedListing(tokenC).excluded[0].reason, GATEWAY_CATALOG_COMPATIBILITY.excludedOperations.agent);
  assert.equal(modelsC.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true);
  const agentOnlySelect = await rpcC.request({ type: "set_model", provider: "gateway", modelId: ID_C_AGENT });
  assert.equal(agentOnlySelect.success, false);
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: revocation wins over cached ETag");
  simulator.revoke(tokenB);
  start = originServer.requests.length;
  const revokedRefresh = await rpcB.prompt("/gateway refresh");
  const revokedMessages = revokedRefresh.notifications.map((notification) => notification.message);
  assert.equal(revokedMessages.some((message) => /rejected the device credential/.test(message)), true);
  assert.equal(revokedMessages.some((message) => /\[unauthorized\]/.test(message)), true);
  assert.equal(revokedMessages.some((message) => /gateway models were removed/.test(message)), true);
  assert.equal(revokedMessages.some((message) => /synthetic-private|reauthenticate.*Token/i.test(message)), false);
  const revokedRecords = expectOriginFlow(start, [{ path: "/v1/providers", auth: tokenB }]);
  assert.ok(revokedRecords[0].ifNoneMatch, "revocation check did not send the cached private ETag");
  assert.equal(revokedRecords[0].status, 401, "revoked credential received a 304");
  const modelsAfterRevoke = await availableModels(rpcB);
  assert.equal(gatewayModels(modelsAfterRevoke).length, 0, "revoked credential kept gateway models");
  assert.equal(modelsAfterRevoke.some((model) => model.provider === "direct-installed" && model.id === "direct-chat"), true);
  const statusAfterRevoke = await rpcB.prompt("/gateway status");
  assert.match(statusAfterRevoke.notifications.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(Object.values(readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {}).some((value) => value === tokenB), false);
  const beforeSecondStatus = originServer.requests.length;
  const secondStatusAfterRevoke = await rpcB.prompt("/gateway status");
  assert.match(secondStatusAfterRevoke.notifications.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(originServer.requests.length, beforeSecondStatus);
  await rpcB.close();
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: forbidden catalog removes models");
  originServer.setIntercept((record) => record.url.startsWith("/v1/providers")
    ? { status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "forbidden", message: "synthetic-private-forbidden", retryable: false } }) }
    : undefined);
  const forbiddenRefresh = await rpcC.prompt("/gateway refresh");
  const forbiddenMessages = forbiddenRefresh.notifications.map((notification) => notification.message);
  assert.equal(forbiddenMessages.some((message) => /not authorized for this Gateway operation/.test(message)), true);
  assert.equal(forbiddenMessages.some((message) => /\[forbidden\]/.test(message)), true);
  assert.equal(forbiddenMessages.some((message) => /permission denied; gateway models were removed/.test(message)), true);
  assert.equal(forbiddenMessages.some((message) => /synthetic-private-forbidden/.test(message)), false);
  assert.equal(gatewayModels(await availableModels(rpcC)).length, 0);
  originServer.clearIntercept();
  const recoveredC = await rpcC.prompt("/gateway refresh");
  assert.match(recoveredC.notifications.at(-1).message, /Gateway catalog refreshed \(revision rev-c1, 0 model\(s\)\)/);
  await rpcC.close();
  guard.assertNoViolations();

  console.log("gateway catalog TUI/RPC smoke: final invariants");
  assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), seededAuth);
  assert.equal(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"), seededModels);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).theme, "dark");
  assert.equal(fs.existsSync(path.join(sandbox, "home", ".pi")), false, "the suite touched ~/.pi");
  for (const { label } of transcripts) assertNoSecrets(transcripts.find((entry) => entry.label === label).transcript, `TUI transcript ${label}`);
  for (const entry of originOutputs) {
    assertNoSecrets(entry.stdout, `${entry.label} RPC stdout`);
    assertNoSecrets(entry.stderr, `${entry.label} RPC stderr`);
  }
  for (const file of listFiles(path.join(agentDir, "sessions"))) {
    assertNoSecrets(fs.readFileSync(file, "utf8"), `session history ${path.basename(file)}`);
  }
  for (const record of originServer.requests) {
    const pathname = record.url.split("?")[0];
    assert.equal(["/v1/me", "/v1/providers", "/v1/models"].includes(pathname), true, `unexpected Gateway endpoint: ${record.url}`);
    assert.match(record.authorization ?? "", /^Bearer synthetic-catalog-device-token-/);
    assert.notEqual(record.authorization, `Bearer ${originKeySentinel}`);
    assert.notEqual(record.authorization, `Bearer ${directKeySentinel}`);
  }
  assert.equal(originServer.requests.some((record) => record.url.startsWith("/v1/inference") || record.url.startsWith("/v1/jobs")), false, "model selection or catalog flow triggered inference/job traffic");
  assert.equal(JSON.stringify(readVaultStore(vaultFile)).includes(originKeySentinel), false);
  console.log("gateway catalog TUI/RPC smoke: PASS");
} finally {
  await originServer.close();
}
