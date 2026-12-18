import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnvironment, establishIsolation, networkGuardEnvironment, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import { assertGatewaySettingsUnchanged, createTestCertificate, markGatewaySettingsSnapshot, readVaultStore, seedSyntheticSession, startSimulatorOrigin } from "./lib/gateway-harness.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const ptyDriverPath = path.join(repoRoot, "extensions/test/lib/pty-session.py");
const vaultExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts");
const companionExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-usage-companion-extension.ts");
const raceTriggerExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-race-trigger-extension.ts");
const sessionUsagePath = path.join(repoRoot, "extensions/session-usage.ts");
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");

const tokenA = "synthetic-usage-token-a";
const tokenB = "synthetic-usage-token-b";
const tokenC = "synthetic-usage-token-c";
const tokenD = "synthetic-usage-token-d";
const tokenE = "synthetic-usage-token-e";
const originKeySentinel = "synthetic-usage-origin-key";
const SECRETS = [tokenA, tokenB, tokenC, tokenD, tokenE, "ana@example.invalid", "bruno@example.invalid", "caio@example.invalid", "dora@example.invalid", "eva@example.invalid", originKeySentinel];

function redact(value) {
  let output = String(value);
  for (const secret of SECRETS) output = output.split(secret).join("[redacted]");
  return output;
}
function assertNoSecrets(value, context) {
  for (const secret of SECRETS) assert.equal(value.includes(secret), false, `${context} contains a synthetic secret`);
}
function stripAnsi(value) {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r/g, "");
}

function makeRoute(overrides) {
  return {
    context: 100000, max_output: 4096, input: ["text", "image"], efforts: ["low", "medium", "high"],
    fast: false, persistent: false, ...overrides,
  };
}
const routeRespA = makeRoute({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" });
const routeMsgA = makeRoute({ route_id: "route-msg-a", provider: "anthropic", model: "claude-sonnet-5-5", name: "Claude", operation: "messages" });
const routes = [routeRespA, routeMsgA];
const providers = [
  { id: "anthropic", health: "healthy", operations: ["messages"] },
  { id: "openai", health: "healthy", operations: ["responses"] },
];
const identityA = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const identityB = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };
const identityC = { issuer: "synthetic-issuer", identity: "caio@example.invalid", organization: "org-c", device: "device-c" };
const identityD = { issuer: "synthetic-issuer", identity: "dora@example.invalid", organization: "org-d", device: "device-d" };
const identityE = { issuer: "synthetic-issuer", identity: "eva@example.invalid", organization: "org-e", device: "device-e" };
const accounts = [
  { credential: tokenA, profile: identityA, providers, routes, revision: "rev-usage-1" },
  { credential: tokenB, profile: identityB, providers, routes, revision: "rev-usage-1" },
  { credential: tokenC, profile: identityC, providers, routes, revision: "rev-usage-1" },
  { credential: tokenD, profile: identityD, providers, routes, revision: "rev-usage-1" },
  { credential: tokenE, profile: identityE, providers, routes, revision: "rev-usage-1" },
];
const simulator = createGatewaySimulator({ accounts });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
const guard = networkGuardEnvironment(sandbox);
const ID_RESP_A = "openai/responses/route-resp-a";
const ID_MSG_A = "anthropic/messages/route-msg-a";
const ID_RESP_B = "openai/responses/route-resp-b";

const sessionsA = ["usage-rpc-a", "usage-rpc-refresh", "usage-rpc-a2", "usage-rpc-offline", "usage-rpc-stale", "usage-rpc-budget", "usage-tui-race-status", "usage-tui-race-usage"];
const sessionsB = ["usage-rpc-b"];
const sessionsC = ["usage-rpc-revoked"];
const sessionsD = ["usage-rpc-logout", "usage-rpc-status-race"];
const sessionsE = ["usage-rpc-logout-error", "usage-rpc-usage-race"];
const tuiSessions = ["usage-tui-dark", "usage-tui-light", "usage-tui-race-status", "usage-tui-race-usage"];
for (const session of [...sessionsA, ...sessionsB, ...sessionsC, ...sessionsD, ...sessionsE, ...tuiSessions]) seedSyntheticSession(sandbox, session, "Seed usage message.");

function seedVault() {
  const service = {};
  const add = (sessions, token, identity) => {
    const account = gatewayCredentialAccount(origin, identity);
    for (const session of sessions) service[gatewayProfileAccount(session)] = JSON.stringify({ origin, account });
    service[`credential:${account}`] = token;
  };
  add(sessionsA, tokenA, identityA);
  add(sessionsB, tokenB, identityB);
  add(sessionsC, tokenC, identityC);
  add(sessionsD, tokenD, identityD);
  add(sessionsE, tokenE, identityE);
  fs.writeFileSync(vaultFile, JSON.stringify({ "pi.gateway.device.v1": service }), { mode: 0o600 });
}
seedVault();
fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: originKeySentinel } }, null, 2)}\n`);
const seededAuth = fs.readFileSync(path.join(agentDir, "auth.json"), "utf8");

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

const defaultUsagePayload = {
  route_id: "route-resp-a",
  available_usd: "12",
  binding_rule: "connection.week",
  pending_usd: "5",
  official_quota: null,
  used_usd: "155",
  reserved_usd: "5",
  monthly_used_usd: "107",
  monthly_cap_usd: "600",
  weekly_used_usd: "155",
  weekly_cap_usd: "180",
  next_release: "2026-12-01T09:30:00-03:00",
  timezone: "America/Sao_Paulo",
  as_of: "2026-11-30T17:35:00Z",
  unavailable: ["official_quota"],
  usage: { used: "155", reserved: "5", free: "12", limitingRule: "connection.week", resetsAt: "2026-12-01T09:30:00-03:00" },
};
const bBase = {
  available_usd: "20", binding_rule: "principal.week", pending_usd: "0", used_usd: "5", reserved_usd: "0",
  monthly_used_usd: "5", monthly_cap_usd: "100", weekly_used_usd: "5", weekly_cap_usd: "50",
  next_release: "2026-12-10T08:00:00Z", timezone: "UTC", as_of: "2026-11-30T17:35:00Z",
  usage: { used: "5", reserved: "0", free: "20", limitingRule: "principal.week", resetsAt: "2026-12-10T08:00:00Z" },
};

function quotaFor(mode) {
  if (mode === "absent") return null;
  if (mode === "zero") {
    return { source: "provider", unit: "percent", used: 100, remaining: 0, status: "zero", reset_at: "2026-12-02T10:00:00Z", observed_at: "2026-11-30T17:35:00Z", valid_until: "2027-01-01T00:00:00Z" };
  }
  if (mode === "stale") {
    return { source: "provider", unit: "percent", used: 68, remaining: 32, status: "stale", observed_at: "2026-11-29T10:00:00Z", valid_until: "2026-11-30T10:00:00Z" };
  }
  if (mode === "estimated") {
    return { source: "cache-estimated", unit: "percent", used: 68, remaining: 32, status: "available", quality: "estimated", observed_at: "2026-11-30T17:35:00Z", valid_until: "2027-01-01T00:00:00Z" };
  }
  return { source: "provider", unit: "percent", used: 68, remaining: 32, status: "available", reset_at: "2026-12-02T10:00:00Z", observed_at: "2026-11-30T17:35:00Z", valid_until: "2027-01-01T00:00:00Z" };
}

function buildUsagePayload(routeId, overrides, quotaMode) {
  const usageOverrides = overrides.usage ?? {};
  const rest = { ...overrides };
  delete rest.usage;
  return {
    ...defaultUsagePayload,
    ...rest,
    route_id: routeId,
    official_quota: quotaFor(quotaMode),
    unavailable: quotaMode === "absent" ? ["official_quota"] : [],
    usage: { ...defaultUsagePayload.usage, ...usageOverrides },
  };
}

let quotaModeA = "absent";
let quotaModeB = "absent";
let aOverrides = {};
let bOverrides = {};
let dOverrides = {};
let eOverrides = {};
let usageBehavior;
let specialIntercept;
const usageCalls = [];
const jsonHeaders = { "content-type": "application/json", "cache-control": "no-store" };
const usageResponse = (body) => ({ status: 200, headers: jsonHeaders, body: JSON.stringify(body) });

originServer.setIntercept(async (record) => {
  if (specialIntercept) {
    const injected = await specialIntercept(record);
    if (injected) return injected;
  }
  if (!record.url.startsWith("/v1/me/usage")) return undefined;
  const call = { url: record.url, authorization: record.authorization };
  usageCalls.push(call);
  if (usageBehavior) {
    const custom = await usageBehavior(record, call);
    if (custom) return custom;
  }
  const routeId = new URL(record.url, "https://gateway.synthetic.invalid").searchParams.get("route_id") ?? "";
  if (record.authorization === `Bearer ${tokenA}`) return usageResponse(buildUsagePayload(routeId, aOverrides, quotaModeA));
  if (record.authorization === `Bearer ${tokenB}`) return usageResponse(buildUsagePayload(routeId, { ...bBase, ...bOverrides }, quotaModeB));
  if (record.authorization === `Bearer ${tokenD}`) return usageResponse(buildUsagePayload(routeId, dOverrides, "absent"));
  if (record.authorization === `Bearer ${tokenE}`) return usageResponse(buildUsagePayload(routeId, eOverrides, "absent"));
  return { status: 401, headers: jsonHeaders, body: JSON.stringify({ error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false } }) };
});

const commonFlags = ["--offline", "--model", "openai/gpt-4o-mini", "--no-mcp", "--no-tools", "--no-skills", "--no-context-files", "--no-prompt-templates"];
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

function createRpcSession({ sessionId, env, label, extensions = [vaultExtensionPath], flags = commonFlags }) {
  const args = [piCliPath, "--mode", "rpc", ...flags, ...extensions.flatMap((ext) => ["--extension", ext]), "--session-id", sessionId];
  const child = spawn(process.execPath, args, { cwd: sandbox, env, stdio: ["pipe", "pipe", "pipe"] });
  processes.push(child);
  let stdoutText = "";
  let stderrText = "";
  let lineBuffer = "";
  const records = [];
  const unparsedLines = [];
  const pending = new Map();
  let sequence = 0;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutText += chunk;
    lineBuffer += chunk;
    let newline = lineBuffer.indexOf("\n");
    while (newline >= 0) {
      const rawLine = lineBuffer.slice(0, newline).replace(/\r$/, "");
      lineBuffer = lineBuffer.slice(newline + 1);
      newline = lineBuffer.indexOf("\n");
      if (!rawLine.trim()) continue;
      let record;
      try { record = JSON.parse(rawLine); } catch { unparsedLines.push(rawLine); continue; }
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

  function request(payload, timeoutMs = 25_000) {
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
  async function prompt(message, timeoutMs = 25_000) {
    const start = records.length;
    const response = await request({ type: "prompt", message }, timeoutMs);
    const emitted = records.slice(start).filter((record) => record.type === "extension_ui_request");
    return {
      response,
      notifications: emitted.filter((record) => record.method === "notify"),
      setStatuses: emitted.filter((record) => record.method === "setStatus"),
      emitted,
    };
  }
  async function waitFor(predicate, { timeoutMs = 25_000, fromIndex = 0, label: waitLabel = "record" } = {}) {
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
  async function setModel(modelId, provider = "gateway") {
    const response = await request({ type: "set_model", provider, modelId });
    assert.equal(response.success, true, `${label}: set_model failed: ${redact(JSON.stringify(response))}`);
    return response;
  }
  async function refreshCatalog() {
    const result = await prompt("/gateway refresh");
    const notification = result.notifications.at(-1);
    assert.ok(notification && /Gateway catalog (refreshed|unchanged)/.test(notification.message), `${label}: refresh failed: ${redact(JSON.stringify(result.notifications))}`);
    return result;
  }
  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3_000);
      await exited;
      clearTimeout(killTimer);
    }
    assert.equal(unparsedLines.length, 0, `${label}: RPC stdout contained non-JSON text: ${redact(unparsedLines[0] ?? "")}`);
    assertNoSecrets(stdoutText, `${label} RPC stdout`);
    assertNoSecrets(stderrText, `${label} RPC stderr`);
    transcripts.push({ label, stdout: stdoutText, stderr: stderrText });
    return { stdoutText, stderrText, records };
  }
  return { request, prompt, waitFor, setModel, refreshCatalog, close, get records() { return records; }, get stdoutText() { return stdoutText; } };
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
function startupSteps(extra = []) {
  return [
    { waitFor: "Press ctrl+o to show full startup help", timeoutMs: 25_000 },
    { sleepMs: 200 },
    ...extra,
    { send: "\u0004" },
  ];
}
async function runTui({ sessionId, env, steps, label, cols = 120, rows = 40, extensions = [vaultExtensionPath] }) {
  const transcriptPath = path.join(sandbox, `usage-tui-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...commonFlags, ...extensions.flatMap((ext) => ["--extension", ext]), "--session-id", sessionId],
    cwd: sandbox,
    env,
    transcript: transcriptPath,
    steps,
    cols,
    rows,
    exitTimeoutMs: 8_000,
  };
  const driver = await runProcess("python3", [ptyDriverPath], { env: cleanEnvironment(sandbox), input: JSON.stringify(config), timeoutMs: 80_000 });
  const transcript = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
  transcripts.push({ label, transcript });
  let result;
  try { result = JSON.parse(driver.stdout.trim()); } catch { result = { ok: false, exitCode: driver.code, error: `invalid driver output: ${redact(driver.stdout.slice(-500))}` }; }
  if (!result.ok || result.exitCode !== 0) {
    throw new Error(`${label} TUI failed: ${result.error ?? `exit ${result.exitCode}`}\n${redact(transcript.slice(-2500))}`);
  }
  assertNoSecrets(transcript, `${label} TUI transcript`);
  return { transcript, plain: stripAnsi(transcript), result };
}

function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function responsesSseText(text, id = "resp_usage", usage = { input_tokens: 3, output_tokens: 2, total_tokens: 5 }) {
  return frames([
    ["", { type: "response.created", response: { id } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_usage", role: "assistant", content: [] } }],
    ["", { type: "response.output_text.delta", output_index: 0, delta: text }],
    ["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_usage", role: "assistant", content: [{ type: "output_text", text }] } }],
    ["", { type: "response.completed", response: { id, status: "completed", output: [], usage } }],
  ]);
}

try {
  console.log("gateway usage real PI: status, usage detail and footer");
  const rpcA = createRpcSession({ sessionId: "usage-rpc-a", env: piEnv(), label: "usage-rpc-a", extensions: [vaultExtensionPath, sessionUsagePath] });
  try {
    await rpcA.refreshCatalog();
    const commands = await rpcA.request({ type: "get_commands" });
    const commandNames = commands.data.commands.map((entry) => entry.name);
    assert.equal(commandNames.filter((name) => name === "gateway").length, 1, "gateway command registered more than once");
    assert.equal(commandNames.filter((name) => name === "usage").length, 1, "local /usage was replaced or duplicated");
    const statusResult = await rpcA.prompt("/gateway status");
    const statusText = statusResult.notifications.at(-1)?.message ?? "";
    assert.match(statusText, /Connected to https:\/\/127\.0\.0\.1/);
    assert.match(statusText, /as a\*\*\*@example\.invalid \(org-a\); providers: anthropic, openai/);
    assert.match(statusText, /device: de\*\*\*-a/);
    assert.match(statusText, /state: connected/);
    assert.match(statusText, /revision: rev-usage-1/);
    assert.match(statusText, /models: 2/);
    assert.match(statusText, /catalog: current \(fetched \d{4}-\d{2}-\d{2} \d{2}:\d{2} GMT/);
    assert.match(statusText, /providers health: anthropic=healthy, openai=healthy/);
    assert.equal(statusText.includes("device-a"), false, "raw device id leaked in status");

    const beforeSelect = usageCalls.length;
    await rpcA.setModel(ID_RESP_A);
    assert.equal(usageCalls.length, beforeSelect, "selecting a model before activation triggered a usage request");

    quotaModeA = "absent";
    const usageResult = await rpcA.prompt("/gateway usage");
    const detail = usageResult.notifications.at(-1)?.message ?? "";
    assert.match(detail, /^Gateway usage · route route-resp-a/m);
    assert.match(detail, /effective balance: US\$ 12 \(derived\)/);
    assert.match(detail, /used: US\$ 155 \(measured\)/);
    assert.match(detail, /reserved: US\$ 5 \(measured\)/);
    assert.match(detail, /pending: US\$ 5 \(measured\)/);
    assert.match(detail, /most restrictive window: connection\.week/);
    assert.match(detail, /next release: 2026-12-01 09:30 GMT-3 \(America\/Sao_Paulo\)/);
    assert.match(detail, /monthly: used US\$ 107 \(measured\), cap US\$ 600 \(limit\)/);
    assert.match(detail, /weekly: used US\$ 155 \(measured\), cap US\$ 180 \(limit\)/);
    assert.match(detail, /official quota: unavailable \(not provided\)/);
    assert.match(detail, /as of: 2026-11-30 14:35 GMT-3 \(America\/Sao_Paulo\)/);
    const footerAbsent = usageResult.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1);
    assert.equal(footerAbsent?.statusText, "GW US$ 12 | connection.week | quota unavailable");
    assert.ok([...footerAbsent.statusText].length <= 80, "footer text exceeded 80 columns");
    assert.equal(usageCalls.at(-1).url, "/v1/me/usage?route_id=route-resp-a");
    assert.equal(usageCalls.at(-1).authorization, `Bearer ${tokenA}`);
    assert.equal(simulator.inferenceRequests().length, 0, "usage query sent an inference request");

    const checkQuota = async (mode, expectedDetail, expectedFooter, forbidden = []) => {
      quotaModeA = mode;
      const result = await rpcA.prompt("/gateway usage");
      const message = result.notifications.at(-1)?.message ?? "";
      for (const pattern of expectedDetail) assert.match(message, pattern, `${mode} detail: ${message}`);
      for (const text of forbidden) assert.equal(message.includes(text), false, `${mode} detail unexpectedly contains ${text}`);
      const footer = result.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText;
      assert.equal(footer, expectedFooter, `${mode} footer`);
      assert.ok([...footer].length <= 80, `${mode} footer exceeded 80 columns`);
      return { message, footer };
    };
    await checkQuota("zero", [/official quota: 0% remaining/, /official; source provider/], "GW US$ 12 | connection.week | quota 0%");
    await checkQuota("stale", [/official quota: stale \(Desatualizada\)/, /last observed/, /valid until/], "GW US$ 12 | connection.week | quota stale", ["remaining 32%"]);
    await checkQuota("available", [/official quota: used 68%, remaining 32% \(official; source provider;/, /reset /, /observed/, /valid until/], "GW US$ 12 | connection.week | quota 32% left");
    await checkQuota("estimated", [/official quota: estimated used 68%, remaining 32%; not official;/, /source cache-estimated/], "GW US$ 12 | connection.week | quota estimated", ["(official;"]);
    quotaModeA = "absent";
    assert.equal(usageCalls.length, 5, "each explicit usage query should read /v1/me/usage once");
    assert.equal(simulator.inferenceRequests().length, 0, "quota checks sent inference requests");

    aOverrides = { binding_rule: "接続週間".repeat(30) };
    const wideUsage = await rpcA.prompt("/gateway usage");
    const wideFooter = wideUsage.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText ?? "";
    assert.ok(visibleWidth(wideFooter) <= 80, `wide footer exceeded 80 columns: ${visibleWidth(wideFooter)}`);
    assert.match(wideFooter, /^GW US\$ 12 \|/);
    assert.match(wideFooter, /\| quota unavailable$/);
    aOverrides = {};
    const localUsage = await rpcA.prompt("/usage");
    assert.equal(localUsage.response.success, true);
    assert.equal(localUsage.response.data?.disposition, "handled");
    const help = await rpcA.prompt("/gateway help");
    assert.match(help.notifications.at(-1)?.message ?? "", /\/gateway usage \[route_id\]/);
    const uiRequests = rpcA.records.filter((record) => record.type === "extension_ui_request");
    assert.ok(uiRequests.length > 0);
    for (const request of uiRequests) assert.ok(["notify", "setStatus"].includes(request.method), `unexpected RPC UI method ${request.method}`);
  } finally {
    await rpcA.close().catch(() => undefined);
  }
  console.log("  status, usage detail, footer and quota states ok");

  console.log("gateway usage real PI: refresh, liquidation and stale response generation");
  const rpcRefresh = createRpcSession({ sessionId: "usage-rpc-refresh", env: piEnv(), label: "usage-rpc-refresh" });
  try {
    await rpcRefresh.refreshCatalog();
    await rpcRefresh.setModel(ID_RESP_A);
    quotaModeA = "absent";
    aOverrides = {};
    const initial = await rpcRefresh.prompt("/gateway usage");
    assert.equal(initial.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText, "GW US$ 12 | connection.week | quota unavailable");

    const usageBeforeRefresh = usageCalls.length;
    aOverrides = { available_usd: "12.5", usage: { free: "12.5" } };
    const refreshResult = await rpcRefresh.prompt("/gateway refresh");
    assert.match(refreshResult.notifications.at(-1)?.message ?? "", /Gateway catalog (refreshed|unchanged)/);
    await rpcRefresh.waitFor((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage" && record.statusText === "GW US$ 12.5 | connection.week | quota unavailable", { timeoutMs: 10_000, label: "usage refresh footer" });
    assert.ok(usageCalls.length > usageBeforeRefresh, "catalog refresh did not refresh usage");
    assert.equal(usageCalls.at(-1).url, "/v1/me/usage?route_id=route-resp-a");

    aOverrides = { available_usd: "11.5", usage: { free: "11.5" } };
    simulator.setInference(() => new Response(responsesSseText("usage settle"), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-usage-settle" } }));
    const inferenceMark = simulator.inferenceRequests().length;
    const promptStart = rpcRefresh.records.length;
    const promptResponse = await rpcRefresh.request({ type: "prompt", message: "settle usage" });
    assert.equal(promptResponse.success, true);
    await rpcRefresh.waitFor((record) => record.type === "agent_settled", { fromIndex: promptStart, timeoutMs: 25_000, label: "settlement" });
    await rpcRefresh.waitFor((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage" && record.statusText === "GW US$ 11.5 | connection.week | quota unavailable", { fromIndex: promptStart, timeoutMs: 10_000, label: "settlement usage footer" });
    assert.equal(simulator.inferenceRequests().length - inferenceMark, 1, "settlement refresh sent another inference request");
    assert.equal(usageCalls.at(-1).url, "/v1/me/usage?route_id=route-resp-a");

    aOverrides = {};
    let releaseHeld;
    const held = new Promise((resolve) => { releaseHeld = resolve; });
    let markHeldStarted;
    const heldStarted = new Promise((resolve) => { markHeldStarted = resolve; });
    usageBehavior = async (record) => {
      const routeId = new URL(record.url, "https://gateway.synthetic.invalid").searchParams.get("route_id");
      if (routeId === "route-resp-a") {
        markHeldStarted();
        await held;
        return usageResponse(buildUsagePayload("route-resp-a", { available_usd: "77", usage: { free: "77" } }, "absent"));
      }
      if (routeId === "route-msg-a") {
        return usageResponse(buildUsagePayload("route-msg-a", { available_usd: "8", usage: { free: "8" } }, "absent"));
      }
      return undefined;
    };
    simulator.setInference(() => new Response(responsesSseText("hold settle"), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-usage-hold" } }));
    const holdStart = rpcRefresh.records.length;
    await rpcRefresh.request({ type: "prompt", message: "hold settle" });
    await rpcRefresh.waitFor((record) => record.type === "agent_settled", { fromIndex: holdStart, timeoutMs: 25_000, label: "hold settlement" });
    await Promise.race([heldStarted, new Promise((_, reject) => setTimeout(() => reject(new Error("held usage request did not start")), 8_000))]);
    await rpcRefresh.setModel(ID_MSG_A);
    await rpcRefresh.waitFor((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage" && record.statusText === "GW US$ 8 | connection.week | quota unavailable", { fromIndex: holdStart, timeoutMs: 10_000, label: "model switch footer" });
    const beforeRelease = rpcRefresh.records.length;
    releaseHeld();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterRelease = rpcRefresh.records.slice(beforeRelease).filter((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage");
    assert.equal(afterRelease.some((entry) => String(entry.statusText).includes("77")), false, "stale response from previous route was published");
    assert.equal(rpcRefresh.records.some((record) => JSON.stringify(record).includes("US$ 77")), false, "stale value appeared in RPC records");
    const lastFooter = rpcRefresh.records.filter((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage").at(-1)?.statusText;
    assert.equal(lastFooter, "GW US$ 8 | connection.week | quota unavailable");
    usageBehavior = undefined;
  } finally {
    usageBehavior = undefined;
    await rpcRefresh.close().catch(() => undefined);
  }
  console.log("  refresh, liquidation and stale response generation ok");

  console.log("gateway usage real PI: budget_exhausted reports rule and release without retry");
  const rpcBudget = createRpcSession({ sessionId: "usage-rpc-budget", env: piEnv(), label: "usage-rpc-budget" });
  try {
    await rpcBudget.refreshCatalog();
    await rpcBudget.setModel(ID_RESP_A);
    simulator.setInference(() => Response.json({
      error: {
        code: "budget_exhausted",
        message: "A conexão tem US$ 12 livres nesta semana; a reserva exige US$ 13.",
        binding_rule: "connection.week",
        next_release: "2026-12-01T09:30:00-03:00",
        retryable: false,
        request_id: "req-usage-budget",
      },
    }, { status: 429, headers: { "retry-after": "5", "x-request-id": "req-usage-budget" } }));
    const beforeBudget = simulator.inferenceRequests().length;
    const budgetStart = rpcBudget.records.length;
    const response = await rpcBudget.request({ type: "prompt", message: "budget release" });
    assert.equal(response.success, true);
    await rpcBudget.waitFor((record) => record.type === "agent_settled", { fromIndex: budgetStart, timeoutMs: 25_000, label: "budget settle" });
    const slice = rpcBudget.records.slice(budgetStart);
    const ends = slice.filter((record) => record.type === "message_end" && record.message?.role === "assistant").map((record) => record.message);
    assert.equal(ends.length, 1);
    const message = ends[0];
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage, /out of budget/);
    assert.match(message.errorMessage, /budget_exhausted/);
    assert.match(message.errorMessage, /Binding rule: connection\.week/);
    assert.match(message.errorMessage, /Next release: 2026-12-01T09:30:00-03:00/);
    assert.match(message.errorMessage, /No automatic retry/);
    assert.equal(slice.filter((record) => record.type === "auto_retry_start").length, 0, "budget exhaustion triggered PI auto-retry");
    assert.equal(simulator.inferenceRequests().length - beforeBudget, 1, "budget exhaustion caused another inference request");
    const diagnostic = (message.diagnostics ?? []).find((entry) => entry.type === "gateway_inference_error")?.details;
    assert.equal(diagnostic.bindingRule, "connection.week");
    assert.equal(diagnostic.nextRelease, "2026-12-01T09:30:00-03:00");
    assert.equal(diagnostic.recovery.decision, "review-budget");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(simulator.inferenceRequests().length - beforeBudget, 1, "budget exhaustion retried after the backoff window");
    simulator.setInference(undefined);
  } finally {
    await rpcBudget.close().catch(() => undefined);
  }
  console.log("  budget_exhausted rule, release and no-retry ok");

  console.log("gateway usage real PI: logout clears footer, preserves other status and discards late results");
  const rpcLogout = createRpcSession({ sessionId: "usage-rpc-logout", env: piEnv(), label: "usage-rpc-logout", extensions: [vaultExtensionPath, companionExtensionPath] });
  try {
    await rpcLogout.waitFor((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "companion-status" && record.statusText === "OTHER-EXT-STATUS", { timeoutMs: 20_000, label: "companion status" });
    await rpcLogout.refreshCatalog();
    await rpcLogout.setModel(ID_RESP_A);
    const shown = await rpcLogout.prompt("/gateway usage");
    assert.equal(shown.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText, "GW US$ 12 | connection.week | quota unavailable");
    let releaseLate;
    const lateGate = new Promise((resolve) => { releaseLate = resolve; });
    let markLate;
    const lateStarted = new Promise((resolve) => { markLate = resolve; });
    usageBehavior = async (record) => {
      const routeId = new URL(record.url, "https://gateway.synthetic.invalid").searchParams.get("route_id");
      if (routeId === "route-resp-a") {
        markLate();
        await lateGate;
        return usageResponse(buildUsagePayload("route-resp-a", { available_usd: "99", usage: { free: "99" } }, "absent"));
      }
      return undefined;
    };
    simulator.setInference(() => new Response(responsesSseText("logout settle"), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-usage-logout" } }));
    const logoutSettleStart = rpcLogout.records.length;
    await rpcLogout.request({ type: "prompt", message: "logout settle" });
    await rpcLogout.waitFor((record) => record.type === "agent_settled", { fromIndex: logoutSettleStart, timeoutMs: 25_000, label: "logout settlement" });
    await Promise.race([lateStarted, new Promise((_, reject) => setTimeout(() => reject(new Error("late usage request did not start")), 8_000))]);
    const logoutStart = rpcLogout.records.length;
    const logout = await rpcLogout.prompt("/gateway logout");
    assert.match(logout.notifications.at(-1)?.message ?? "", /Gateway disconnected from this PI session/);
    const cleared = rpcLogout.records.slice(logoutStart).filter((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage");
    assert.equal(cleared.some((entry) => entry.statusText === undefined), true, "logout did not clear the gateway footer");
    const companionCleared = rpcLogout.records.some((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "companion-status" && record.statusText === undefined);
    assert.equal(companionCleared, false, "logout cleared another extension's status");
    const beforeLate = rpcLogout.records.length;
    releaseLate();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const lateSlice = rpcLogout.records.slice(beforeLate);
    assert.equal(lateSlice.some((record) => JSON.stringify(record).includes("US$ 99")), false, "late usage response after logout was published");
    assert.equal(lateSlice.some((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage" && record.statusText !== undefined), false, "late response set the footer after logout");
    const lastGatewayFooter = rpcLogout.records.filter((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage").at(-1);
    assert.equal(lastGatewayFooter?.statusText, undefined);
    const vaultAfterLogout = readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {};
    assert.equal(Object.values(vaultAfterLogout).includes(tokenD), false, "logout kept the device credential");
  } finally {
    usageBehavior = undefined;
    await rpcLogout.close().catch(() => undefined);
  }

  const rpcLateError = createRpcSession({ sessionId: "usage-rpc-logout-error", env: piEnv(), label: "usage-rpc-logout-error" });
  try {
    await rpcLateError.refreshCatalog();
    await rpcLateError.setModel(ID_RESP_A);
    const shown = await rpcLateError.prompt("/gateway usage");
    assert.equal(shown.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText, "GW US$ 12 | connection.week | quota unavailable");
    let releaseError;
    const errorGate = new Promise((resolve) => { releaseError = resolve; });
    let markError;
    const errorStarted = new Promise((resolve) => { markError = resolve; });
    let armed = true;
    usageBehavior = async () => {
      if (!armed) return undefined;
      armed = false;
      markError();
      await errorGate;
      return { status: 401, headers: jsonHeaders, body: JSON.stringify({ error: { code: "unauthorized", message: "Synthetic late revoke.", retryable: false } }) };
    };
    simulator.setInference(() => new Response(responsesSseText("late error settle"), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "gw-usage-late-error" } }));
    const settleStart = rpcLateError.records.length;
    await rpcLateError.request({ type: "prompt", message: "late error settle" });
    await rpcLateError.waitFor((record) => record.type === "agent_settled", { fromIndex: settleStart, timeoutMs: 25_000, label: "late error settlement" });
    await Promise.race([errorStarted, new Promise((_, reject) => setTimeout(() => reject(new Error("late usage error did not start")), 8_000))]);
    const logout = await rpcLateError.prompt("/gateway logout");
    assert.match(logout.notifications.at(-1)?.message ?? "", /Gateway disconnected/);
    const beforeRelease = rpcLateError.records.length;
    releaseError();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterRelease = rpcLateError.records.slice(beforeRelease);
    assert.equal(afterRelease.some((record) => record.type === "extension_ui_request" && record.method === "notify" && /rejected the device credential|credential rejected|revoked/i.test(record.message ?? "")), false, "late unauthorized error after logout raised a notification");
    const lastFooter = rpcLateError.records.filter((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage").at(-1);
    assert.equal(lastFooter?.statusText, undefined, "late unauthorized error set a footer after logout");
  } finally {
    usageBehavior = undefined;
    await rpcLateError.close().catch(() => undefined);
  }
  console.log("  logout clear, companion status and late result discard ok");

  console.log("gateway usage real PI: two profiles keep indicators separate");
  const rpcA2 = createRpcSession({ sessionId: "usage-rpc-a2", env: piEnv(), label: "usage-rpc-a2" });
  const rpcB = createRpcSession({ sessionId: "usage-rpc-b", env: piEnv(), label: "usage-rpc-b" });
  try {
    await Promise.all([rpcA2.refreshCatalog(), rpcB.refreshCatalog()]);
    await Promise.all([rpcA2.setModel(ID_RESP_A), rpcB.setModel(ID_RESP_A)]);
    quotaModeA = "absent";
    quotaModeB = "absent";
    aOverrides = {};
    bOverrides = {};
    const [resA, resB] = await Promise.all([rpcA2.prompt("/gateway usage"), rpcB.prompt("/gateway usage")]);
    assert.equal(resA.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText, "GW US$ 12 | connection.week | quota unavailable");
    assert.equal(resB.setStatuses.filter((entry) => entry.statusKey === "gateway-usage").at(-1)?.statusText, "GW US$ 20 | principal.week | quota unavailable");
    assert.equal(JSON.stringify(rpcA2.records).includes("principal.week"), false, "profile A saw profile B rule");
    assert.equal(JSON.stringify(rpcA2.records).includes("US$ 20"), false, "profile A saw profile B balance");
    assert.equal(JSON.stringify(rpcB.records).includes("connection.week"), false, "profile B saw profile A rule");
    assert.equal(JSON.stringify(rpcB.records).includes("US$ 12"), false, "profile B saw profile A balance");
    assert.ok(usageCalls.some((call) => call.authorization === `Bearer ${tokenA}`));
    assert.ok(usageCalls.some((call) => call.authorization === `Bearer ${tokenB}`));
  } finally {
    await Promise.all([rpcA2.close().catch(() => undefined), rpcB.close().catch(() => undefined)]);
  }

  console.log("gateway usage real PI TUI: dark, light and 80-column footer");
  const settingsPath = path.join(agentDir, "settings.json");
  const loginUsageSteps = [
    ...loginSteps(tokenA),
    { waitFor: "Connected to ", timeoutMs: 12_000 },
    { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
    { send: "/model gateway/openai/responses/route-resp-a\r" },
    { waitFor: "Model: ", timeoutMs: 8_000 },
    { send: "/gateway usage\r" },
    { waitFor: "Gateway usage", timeoutMs: 12_000 },
    { sleepMs: 500 },
  ];
  fs.writeFileSync(settingsPath, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
  const darkSnapshot = markGatewaySettingsSnapshot(sandbox);
  const darkRun = await runTui({ sessionId: "usage-tui-dark", env: piEnv(), steps: startupSteps(loginUsageSteps), label: "usage-dark", cols: 120, rows: 40 });
  assert.equal(darkRun.plain.includes("GW US$ 12 | connection.week | quota unavailable"), true, "dark TUI footer missing");
  assert.match(darkRun.plain, /Gateway usage · route route-resp-a/);
  assert.match(darkRun.plain, /effective balance: US\$ 12 \(derived\)/);
  assertGatewaySettingsUnchanged(sandbox, darkSnapshot);

  fs.writeFileSync(settingsPath, `${JSON.stringify({ theme: "light" }, null, 2)}\n`);
  const lightSnapshot = markGatewaySettingsSnapshot(sandbox);
  const lightRun = await runTui({ sessionId: "usage-tui-light", env: piEnv(), steps: startupSteps(loginUsageSteps), label: "usage-light-narrow", cols: 80, rows: 40 });
  assert.equal(lightRun.plain.includes("GW US$ 12 | connection.week | quota unavailable"), true, "light narrow TUI footer missing or truncated");
  assert.match(lightRun.plain, /Gateway usage · route route-resp-a/);
  assert.match(lightRun.plain, /effective balance: US\$ 12 \(derived\)/);
  assert.match(lightRun.plain, /most restrictive window: connection\.week/);
  assertGatewaySettingsUnchanged(sandbox, lightSnapshot);

  console.log("gateway usage real PI: status distinguishes offline, stale and revoked");
  const rpcOffline = createRpcSession({ sessionId: "usage-rpc-offline", env: piEnv(), label: "usage-rpc-offline" });
  try {
    await rpcOffline.refreshCatalog();
    specialIntercept = (record) => record.url === "/v1/me"
      ? { status: 503, headers: jsonHeaders, body: JSON.stringify({ error: { code: "unavailable", message: "Synthetic transient outage.", retryable: true } }) }
      : undefined;
    const offline = await rpcOffline.prompt("/gateway status");
    specialIntercept = undefined;
    const offlineText = offline.notifications.at(-1)?.message ?? "";
    assert.match(offlineText, /^Gateway offline:/);
    assert.match(offlineText, /temporarily unavailable/);
    assert.match(offlineText, /\[unavailable\]/);
  } finally {
    specialIntercept = undefined;
    await rpcOffline.close().catch(() => undefined);
  }

  const futureNow = Date.now() + 2 * 24 * 60 * 60 * 1000;
  const rpcStale = createRpcSession({ sessionId: "usage-rpc-stale", env: piEnv({ PI_GATEWAY_TEST_NOW: String(futureNow) }), label: "usage-rpc-stale" });
  try {
    await rpcStale.refreshCatalog();
    const stale = await rpcStale.prompt("/gateway status");
    const staleText = stale.notifications.at(-1)?.message ?? "";
    assert.match(staleText, /state: stale/);
    assert.match(staleText, /catalog: stale/);
    assert.match(staleText, /models: 2/);
  } finally {
    await rpcStale.close().catch(() => undefined);
  }

  const rpcRevoked = createRpcSession({ sessionId: "usage-rpc-revoked", env: piEnv(), label: "usage-rpc-revoked" });
  try {
    await rpcRevoked.refreshCatalog();
    specialIntercept = (record) => record.url === "/v1/me"
      ? { status: 401, headers: jsonHeaders, body: JSON.stringify({ error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false } }) }
      : undefined;
    const first = await rpcRevoked.prompt("/gateway status");
    specialIntercept = undefined;
    const firstText = first.notifications.at(-1)?.message ?? "";
    assert.match(firstText, /rejected the device credential/);
    assert.match(firstText, /\[unauthorized\]/);
    const second = await rpcRevoked.prompt("/gateway status");
    const secondText = second.notifications.at(-1)?.message ?? "";
    assert.match(secondText, /Gateway access revoked/);
    assert.match(secondText, /Configure a Gateway device credential/);
    const vault = readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {};
    assert.equal(Object.values(vault).includes(tokenC), false, "revoked credential remained in the vault");
  } finally {
    specialIntercept = undefined;
    await rpcRevoked.close().catch(() => undefined);
  }

  console.log("gateway usage real PI: late status and usage responses after logout are discarded");
  seedVault();
  const rpcStatusRace = createRpcSession({ sessionId: "usage-rpc-status-race", env: piEnv(), label: "usage-rpc-status-race" });
  try {
    await rpcStatusRace.refreshCatalog();
    let releaseHeldStatus;
    const heldStatusGate = new Promise((resolve) => { releaseHeldStatus = resolve; });
    let markStatusHeld;
    const statusHeld = new Promise((resolve) => { markStatusHeld = resolve; });
    let heldStatusOnce = false;
    specialIntercept = async (record) => {
      if (!heldStatusOnce && record.url === "/v1/me" && record.authorization === `Bearer ${tokenD}`) {
        heldStatusOnce = true;
        markStatusHeld();
        await heldStatusGate;
        return { status: 200, headers: jsonHeaders, body: JSON.stringify(identityD) };
      }
      return undefined;
    };
    const statusRaceStart = rpcStatusRace.records.length;
    const pendingStatus = rpcStatusRace.prompt("/gateway status");
    await Promise.race([statusHeld, new Promise((_, reject) => setTimeout(() => reject(new Error("held status request did not start")), 8_000))]);
    const logout = await rpcStatusRace.prompt("/gateway logout");
    assert.match(logout.notifications.at(-1)?.message ?? "", /Gateway disconnected from this PI session/);
    releaseHeldStatus();
    await pendingStatus;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const statusRaceSlice = rpcStatusRace.records.slice(statusRaceStart);
    assert.equal(JSON.stringify(statusRaceSlice).includes("d***@example.invalid"), false, "late status published profile A identity after logout");
    assert.equal(JSON.stringify(statusRaceSlice).includes("org-d"), false, "late status published profile A organization after logout");
    assert.equal(statusRaceSlice.some((record) => record.type === "extension_ui_request" && record.method === "notify" && /Connected to|state: connected|providers health|\[cancelled\]|cancelled/i.test(record.message ?? "")), false, "late status emitted UI text after logout");
    assert.equal(statusRaceSlice.some((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage"), false, "late status touched the footer");
    const afterRevokedStatus = await rpcStatusRace.prompt("/gateway status");
    assert.match(afterRevokedStatus.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
    const afterRevokedUsage = await rpcStatusRace.prompt("/gateway usage");
    assert.match(afterRevokedUsage.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
  } finally {
    specialIntercept = undefined;
    await rpcStatusRace.close().catch(() => undefined);
  }

  const rpcUsageRace = createRpcSession({ sessionId: "usage-rpc-usage-race", env: piEnv(), label: "usage-rpc-usage-race" });
  try {
    await rpcUsageRace.refreshCatalog();
    await rpcUsageRace.setModel(ID_RESP_A);
    let releaseHeldUsage;
    const heldUsageGate = new Promise((resolve) => { releaseHeldUsage = resolve; });
    let markUsageHeld;
    const usageHeld = new Promise((resolve) => { markUsageHeld = resolve; });
    let heldUsageOnce = false;
    specialIntercept = async (record) => {
      if (!heldUsageOnce && record.url.startsWith("/v1/me/usage") && record.authorization === `Bearer ${tokenE}`) {
        heldUsageOnce = true;
        markUsageHeld();
        await heldUsageGate;
        return usageResponse(buildUsagePayload("route-resp-a", { available_usd: "17", usage: { free: "17" } }, "absent"));
      }
      return undefined;
    };
    const usageRaceStart = rpcUsageRace.records.length;
    const pendingUsage = rpcUsageRace.prompt("/gateway usage");
    await Promise.race([usageHeld, new Promise((_, reject) => setTimeout(() => reject(new Error("held usage request did not start")), 8_000))]);
    const logout = await rpcUsageRace.prompt("/gateway logout");
    assert.match(logout.notifications.at(-1)?.message ?? "", /Gateway disconnected/);
    releaseHeldUsage();
    await pendingUsage;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const usageRaceSlice = rpcUsageRace.records.slice(usageRaceStart);
    const usageText = JSON.stringify(usageRaceSlice);
    assert.equal(usageText.includes("US$ 17"), false, "late usage response was published after logout");
    assert.equal(usageText.includes("Gateway usage · route"), false, "late usage detail was notified after logout");
    assert.equal(usageText.includes("effective balance"), false, "late usage balance text appeared after logout");
    assert.equal(usageRaceSlice.some((record) => record.type === "extension_ui_request" && record.method === "setStatus" && record.statusKey === "gateway-usage" && record.statusText !== undefined), false, "late usage published a footer after logout");
    const afterUsageLogout = await rpcUsageRace.prompt("/gateway status");
    assert.match(afterUsageLogout.notifications.at(-1)?.message ?? "", /Configure a Gateway device credential/);
  } finally {
    specialIntercept = undefined;
    await rpcUsageRace.close().catch(() => undefined);
  }
  console.log("  late status and usage after logout discarded ok");

  console.log("gateway usage real PI TUI: late status and usage responses after profile switch are discarded");
  seedVault();
  let releaseAfterBStatus;
  const bActiveStatus = new Promise((resolve) => { releaseAfterBStatus = resolve; });
  let sawBStatus = false;
  let heldAStatus = false;
  specialIntercept = async (record) => {
    if (!sawBStatus && record.authorization === `Bearer ${tokenB}` && record.url.startsWith("/v1/providers")) {
      sawBStatus = true;
      releaseAfterBStatus();
    }
    if (!heldAStatus && record.url === "/v1/me" && record.authorization === `Bearer ${tokenA}`) {
      heldAStatus = true;
      await bActiveStatus;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { status: 200, headers: jsonHeaders, body: JSON.stringify(identityA) };
    }
    return undefined;
  };
  const statusSwitchRun = await runTui({
    sessionId: "usage-tui-race-status",
    env: piEnv(),
    label: "usage-race-status",
    extensions: [vaultExtensionPath, raceTriggerExtensionPath],
    steps: startupSteps([
      { send: "/gateway-race-status\r" },
      { sleepMs: 600 },
      ...loginSteps(tokenB),
      { waitFor: "Switch Gateway profile?", timeoutMs: 8_000 },
      { send: "\r", pauseMs: 300 },
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "b***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 10_000 },
      { send: "/model gateway/openai/responses/route-resp-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/gateway usage\r" },
      { waitFor: "Gateway usage", timeoutMs: 10_000 },
      { sleepMs: 600 },
    ]),
  });
  specialIntercept = undefined;
  assert.equal(heldAStatus, true, "held status request was not used");
  assert.equal(statusSwitchRun.plain.includes("a***@example.invalid"), false, "late status displayed profile A identity after profile switch");
  assert.equal(statusSwitchRun.plain.includes("org-a"), false, "late status displayed profile A organization after profile switch");
  assert.equal(statusSwitchRun.plain.includes("Gateway request was cancelled"), false, "late status showed cancellation after profile switch");
  assert.equal(statusSwitchRun.plain.includes("GW US$ 20 | principal.week | quota unavailable"), true, "profile B footer missing after switch");
  assert.match(statusSwitchRun.plain, /effective balance: US\$ 20 \(derived\)/);

  seedVault();
  let releaseAfterBUsage;
  const bActiveUsage = new Promise((resolve) => { releaseAfterBUsage = resolve; });
  let sawBUsage = false;
  let heldAUsage = false;
  specialIntercept = async (record) => {
    if (!sawBUsage && record.authorization === `Bearer ${tokenB}` && record.url.startsWith("/v1/providers")) {
      sawBUsage = true;
      releaseAfterBUsage();
    }
    if (!heldAUsage && record.url.startsWith("/v1/me/usage") && record.authorization === `Bearer ${tokenA}`) {
      heldAUsage = true;
      await bActiveUsage;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return usageResponse(buildUsagePayload("route-resp-a", { available_usd: "17", usage: { free: "17" } }, "absent"));
    }
    return undefined;
  };
  const usageSwitchRun = await runTui({
    sessionId: "usage-tui-race-usage",
    env: piEnv(),
    label: "usage-race-usage",
    extensions: [vaultExtensionPath, raceTriggerExtensionPath],
    steps: startupSteps([
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 10_000 },
      { send: "/model gateway/openai/responses/route-resp-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/gateway-race-usage\r" },
      { sleepMs: 700 },
      ...loginSteps(tokenB),
      { waitFor: "Switch Gateway profile?", timeoutMs: 8_000 },
      { send: "\r", pauseMs: 300 },
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "b***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway refresh\r" },
      { waitFor: "Gateway catalog", timeoutMs: 10_000 },
      { send: "/model gateway/openai/responses/route-resp-a\r" },
      { waitFor: "Model: ", timeoutMs: 8_000 },
      { send: "/gateway usage\r" },
      { waitFor: "Gateway usage", timeoutMs: 10_000 },
      { sleepMs: 600 },
    ]),
  });
  specialIntercept = undefined;
  assert.equal(heldAUsage, true, "held usage request was not used");
  assert.equal(usageSwitchRun.plain.includes("US$ 17"), false, "late usage displayed profile A balance after profile switch");
  assert.equal(usageSwitchRun.plain.includes("most restrictive window: connection.week"), false, "late usage displayed profile A rule after profile switch");
  assert.equal(usageSwitchRun.plain.includes("Gateway request was cancelled"), false, "late usage showed cancellation after profile switch");
  assert.equal(usageSwitchRun.plain.includes("GW US$ 20 | principal.week | quota unavailable"), true, "profile B footer missing after switch");
  assert.match(usageSwitchRun.plain, /effective balance: US\$ 20 \(derived\)/);
  assert.match(usageSwitchRun.plain, /most restrictive window: principal\.week/);
  console.log("  late status and usage after profile switch discarded ok");

  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), seededAuth);
  guard.assertNoViolations();
  for (const entry of transcripts) {
    if (entry.stdout) assertNoSecrets(entry.stdout, `${entry.label} stdout`);
    if (entry.transcript) assertNoSecrets(entry.transcript, `${entry.label} transcript`);
  }
  console.log("gateway usage TUI/RPC smoke: PASS");
} finally {
  usageBehavior = undefined;
  specialIntercept = undefined;
  for (const process of processes) {
    if (process.exitCode === null) {
      try { process.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }
  await originServer.close();
}
