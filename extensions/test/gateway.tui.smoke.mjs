import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  cleanEnvironment,
  establishIsolation,
  networkGuardEnvironment,
  sandboxRoot,
} from "./lib/isolated-test.mjs";
import { loadJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
// The macOS native Keychain helper (extensions/gateway/vault.swift) is not
// exercised on Linux; macOS native storage remains unverified by this suite.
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
const defaultExtensionPath = path.join(repoRoot, "extensions/gateway/index.ts");
const vaultExtensionPath = path.join(repoRoot, "extensions/test/fixtures/gateway-test-vault-extension.ts");
// The fixture enables the test-only allowLoopback override for the synthetic
// HTTPS simulator on 127.0.0.1; production gatewayExtension never enables it.
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const { createJiti } = await loadJiti(import.meta.url);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));

const tokenA = "synthetic-device-token-a";
const tokenB = "synthetic-device-token-b";
const tokenD = "synthetic-device-token-d";
const tokenE = "synthetic-device-token-e";
const wrongToken = "synthetic-wrong-device-token";
const personalSentinel = "synthetic-personal-key-sentinel";
const originKeySentinel = "synthetic-origin-key-sentinel";
const SECRETS = [tokenA, tokenB, tokenD, tokenE, wrongToken, personalSentinel, originKeySentinel];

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

function runProcess(command, args, { env, input, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const originOutputs = [];
const transcripts = [];
let tuiCounter = 0;

function createRpcSession({ extensionPath, args = [], env, label }) {
  const child = spawn(process.execPath, [piCliPath, "--mode", "rpc", ...commonFlags, "--extension", extensionPath, ...args], {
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
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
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
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 3_000);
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

async function runTui({ extensionPath, args = [], env, steps, label }) {
  const transcriptPath = path.join(sandbox, `tui-${++tuiCounter}-${label}.log`);
  const config = {
    argv: [process.execPath, piCliPath, ...commonFlags, "--extension", extensionPath, ...args],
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
  try {
    result = JSON.parse(driver.stdout.trim());
  } catch {
    result = { ok: false, exitCode: driver.code, error: `invalid driver output: ${redact(driver.stdout.slice(-500))}` };
  }
  if (!result.ok || result.exitCode !== 0) {
    throw new Error(`${label} TUI failed: ${result.error ?? `exit ${result.exitCode}`}\n${redact(transcript.slice(-2500))}`);
  }
  return { transcript, result };
}

const accounts = [
  {
    credential: tokenA,
    profile: { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" },
    provider: { id: "provider-a", health: "healthy", operations: ["chat"] },
  },
  {
    credential: tokenB,
    profile: { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" },
    provider: { id: "provider-b", health: "healthy", operations: ["chat"] },
  },
  {
    credential: tokenD,
    profile: { issuer: "synthetic-issuer", identity: "dora@example.invalid", organization: "org-d", device: "device-d" },
    provider: { id: "provider-d", health: "healthy", operations: ["chat"] },
  },
  {
    credential: tokenE,
    profile: { issuer: "synthetic-issuer", identity: "eva@example.invalid", organization: "org-e", device: "device-e" },
    provider: { id: "provider-e", health: "healthy", operations: ["chat"] },
  },
];
const simulator = createGatewaySimulator({ accounts });
const certificate = createTestCertificate(sandbox);
const originServer = await startSimulatorOrigin(simulator, certificate);
const origin = originServer.origin;
const vaultFile = path.join(sandbox, "test-vault.json");
const agentDir = path.join(sandbox, "agent");
seedSyntheticSession(sandbox, "synthetic-session-a");
seedSyntheticSession(sandbox, "synthetic-session-b");
seedSyntheticSession(sandbox, "synthetic-session-logout-a");
seedSyntheticSession(sandbox, "synthetic-session-revoke");
seedSyntheticSession(sandbox, "synthetic-session-ephemeral");
fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: originKeySentinel } }, null, 2)}\n`);
const seededAuth = fs.readFileSync(path.join(agentDir, "auth.json"), "utf8");
const guard = networkGuardEnvironment(sandbox);

function piEnv(overrides = {}) {
  return {
    ...cleanEnvironment(sandbox),
    PI_OFFLINE: "1",
    PI_GATEWAY_URL: origin,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
    PI_GATEWAY_TEST_VAULT_FILE: vaultFile,
    OPENAI_API_KEY: personalSentinel,
    ANTHROPIC_API_KEY: personalSentinel,
    OPENAI_BASE_URL: origin,
    ...guard.env,
    ...overrides,
  };
}

function expectNewOriginRequests(start, expected) {
  const records = originServer.requests.slice(start);
  assert.deepEqual(records.map((record) => record.url), expected.map((entry) => entry.path));
  records.forEach((record, index) => {
    assert.equal(record.authorization, `Bearer ${expected[index].auth}`);
    assert.notEqual(record.authorization, `Bearer ${originKeySentinel}`);
    assert.notEqual(record.authorization, `Bearer ${personalSentinel}`);
  });
  return records;
}

try {
  const baselineRun = await runTui({
    extensionPath: defaultExtensionPath,
    args: ["--session-id", "synthetic-session-baseline"],
    env: piEnv(),
    label: "baseline-startup",
    steps: startupSteps([
      { send: "/gateway login --ephemeral\r" },
      { waitFor: "IP literals and localhost are not allowed", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(baselineRun.transcript.includes("Credential: "), false);
  assert.equal(baselineRun.transcript.includes("Confirm Gateway destination?"), false);
  assert.equal(originServer.requests.length, 0);
  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), seededAuth);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).theme, "dark");
  const settingsSnapshot = markGatewaySettingsSnapshot(sandbox);

  const sessionA = "synthetic-session-a";
  let start = originServer.requests.length;
  const loginA = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", sessionA],
    env: piEnv(),
    label: "login-a",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway status\r" },
      { waitFor: "providers: provider-a", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(loginA.transcript.includes(tokenA), false, "TUI transcript leaked the credential");
  assert.match(loginA.transcript, /•/);
  assert.match(loginA.transcript, /Connected to https:\/\/127\.0\.0\.1/);
  expectNewOriginRequests(start, [
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
  ]);
  guard.assertNoViolations();
  const vaultStore = readVaultStore(vaultFile);
  const serviceStore = vaultStore["pi.gateway.device.v1"];
  assert.ok(serviceStore);
  const vaultEntries = Object.entries(serviceStore);
  const credentialEntries = vaultEntries.filter(([key]) => key.startsWith("credential:"));
  const profileEntries = vaultEntries.filter(([key]) => key.startsWith("profile:"));
  assert.equal(credentialEntries.length, 1);
  assert.equal(credentialEntries[0][1], tokenA);
  assert.equal(profileEntries.length, 1);
  assert.deepEqual(JSON.parse(profileEntries[0][1]), { origin, account: credentialEntries[0][0].slice("credential:".length) });

  start = originServer.requests.length;
  const rpcNew = createRpcSession({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-new"],
    env: piEnv(),
    label: "rpc-new-session",
  });
  await rpcNew.request({ type: "get_state" });
  const loginRejected = await rpcNew.prompt("/gateway login");
  assert.equal(loginRejected.response.success, true);
  assert.equal(loginRejected.response.data.disposition, "handled");
  assert.equal(loginRejected.dialogs.length, 0);
  assert.match(loginRejected.notifications.at(-1).message, /Run Gateway login from an interactive PI TUI/);
  const argumentRejected = await rpcNew.prompt("/gateway login synthetic-argument-credential-placeholder");
  assert.match(argumentRejected.notifications.at(-1).message, /Do not pass the Gateway credential as a command argument/);
  const newStatus = await rpcNew.prompt("/gateway status");
  assert.match(newStatus.notifications.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(originServer.requests.length, start);
  await rpcNew.close();

  start = originServer.requests.length;
  const rpcResume = createRpcSession({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", sessionA],
    env: piEnv(),
    label: "rpc-resume-a",
  });
  const resumedState = await rpcResume.request({ type: "get_state" });
  assert.equal(resumedState.data.sessionId, sessionA);
  assert.equal(resumedState.data.messageCount, 1);
  const resumedStatus = await rpcResume.prompt("/gateway status");
  assert.match(resumedStatus.notifications.at(-1).message, /Connected to https:\/\/127\.0\.0\.1/);
  assert.match(resumedStatus.notifications.at(-1).message, /a\*\*\*@example\.invalid \(org-a\); providers: provider-a/);
  assert.equal(resumedStatus.notifications.at(-1).message.includes("provider-b"), false);
  assert.equal(resumedStatus.notifications.at(-1).message.includes("b***"), false);
  expectNewOriginRequests(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
  ]);
  for (const type of ["get_messages", "get_entries", "get_session_stats", "get_commands"]) {
    const diagnostic = await rpcResume.request({ type });
    assert.equal(diagnostic.success, true);
    if (type === "get_messages") {
      assert.equal(JSON.stringify(diagnostic.data.messages).includes("Synthetic old conversation message."), true);
    }
  }
  const resumedClosed = await rpcResume.close();
  assertNoSecrets(resumedClosed.stdoutText, "resumed RPC diagnostics");
  const sessionFiles = listFiles(path.join(agentDir, "sessions"));
  assert.equal(sessionFiles.length > 0, true);
  for (const file of sessionFiles) assertNoSecrets(fs.readFileSync(file, "utf8"), `session file ${path.basename(file)}`);

  start = originServer.requests.length;
  const invalidRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-invalid"],
    env: piEnv(),
    label: "login-invalid",
    steps: startupSteps([
      { send: "/gateway login\r" },
      ...destinationConfirmSteps(),
      { waitFor: "Gateway device credential", timeoutMs: 8_000 },
      { send: wrongToken, pauseMs: 350 },
      { waitFor: "•", timeoutMs: 4_000 },
      { send: "\r", pauseMs: 250 },
      { waitFor: "rejected the device credential", timeoutMs: 10_000 },
    ]),
  });
  assert.equal(invalidRun.transcript.includes("Connected to "), false);
  assert.match(invalidRun.transcript, /\[unauthorized\]/);
  assert.equal(invalidRun.transcript.includes(wrongToken), false);
  expectNewOriginRequests(start, [{ path: "/v1/me", auth: wrongToken }]);
  guard.assertNoViolations();
  assert.equal(JSON.stringify(readVaultStore(vaultFile)).includes(wrongToken), false);
  const vaultAfterInvalid = fs.readFileSync(vaultFile, "utf8");

  start = originServer.requests.length;
  originServer.setIntercept((record) => {
    if (record.url === "/v1/me") {
      return { status: 302, headers: { location: "https://other.synthetic.invalid/v1/me" }, body: "" };
    }
    return undefined;
  });
  const redirectRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-redirect"],
    env: piEnv(),
    label: "login-redirect",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "redirects are not followed", timeoutMs: 10_000 },
    ]),
  });
  originServer.clearIntercept();
  assert.equal(redirectRun.transcript.includes("Connected to "), false);
  assert.match(redirectRun.transcript, /\[redirect\]/);
  assert.equal(redirectRun.transcript.includes(tokenA), false);
  expectNewOriginRequests(start, [{ path: "/v1/me", auth: tokenA }]);
  guard.assertNoViolations();
  assert.equal(fs.readFileSync(vaultFile, "utf8"), vaultAfterInvalid, "redirected login modified the credential store");

  start = originServer.requests.length;
  const vaultFailRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-vault-fail"],
    env: piEnv({ PI_GATEWAY_TEST_VAULT_FAIL: "write" }),
    label: "login-vault-failure",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Test vault write failure.", timeoutMs: 10_000 },
    ]),
  });
  assert.equal(vaultFailRun.transcript.includes("Connected to "), false);
  assert.equal(vaultFailRun.transcript.includes(tokenA), false);
  assert.equal(fs.readFileSync(vaultFile, "utf8"), vaultAfterInvalid, "failed vault write left a partial profile");
  expectNewOriginRequests(start, [{ path: "/v1/me", auth: tokenA }]);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const vaultBeforeNotAllowed = fs.readFileSync(vaultFile, "utf8");
  const notAllowedRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-not-allowed"],
    env: piEnv({ PI_GATEWAY_ALLOWED_ORIGINS: "https://other.synthetic.invalid" }),
    label: "login-not-allowed",
    steps: startupSteps([
      { send: "/gateway login\r" },
      { waitFor: "is not listed in PI_GATEWAY_ALLOWED_ORIGINS", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(notAllowedRun.transcript.includes("Credential: "), false);
  assert.equal(notAllowedRun.transcript.includes("Confirm Gateway destination?"), false);
  assert.match(notAllowedRun.transcript, /\[configuration\]/);
  assert.equal(originServer.requests.length, start);
  assert.equal(fs.readFileSync(vaultFile, "utf8"), vaultBeforeNotAllowed);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const declinedRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-declined"],
    env: piEnv(),
    label: "login-destination-declined",
    steps: startupSteps([
      { send: "/gateway login\r" },
      { waitFor: "Confirm Gateway destination?", timeoutMs: 8_000 },
      { waitFor: `Send the device credential over HTTPS to ${destinationLabel()}?`, timeoutMs: 4_000 },
      { send: "\u001b[B", pauseMs: 250 },
      { send: "\r", pauseMs: 300 },
      { sleepMs: 300 },
      { send: "/gateway status\r" },
      { waitFor: "Configure a Gateway device credential", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(declinedRun.transcript.includes("Credential: "), false);
  assert.equal(declinedRun.transcript.includes("•"), false);
  assert.equal(originServer.requests.length, start);
  assert.equal(fs.readFileSync(vaultFile, "utf8"), vaultBeforeNotAllowed);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const loginB = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-b"],
    env: piEnv(),
    label: "login-b",
    steps: startupSteps([
      ...loginSteps(tokenB),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "b***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway status\r" },
      { waitFor: "providers: provider-b", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(loginB.transcript.includes(tokenB), false);
  expectNewOriginRequests(start, [
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/models", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
  ]);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const switchRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", sessionA],
    env: piEnv(),
    label: "switch-a-to-b",
    steps: startupSteps([
      ...loginSteps(tokenB, { switchConfirm: true }),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "b***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway status\r" },
      { waitFor: "providers: provider-b", timeoutMs: 8_000 },
    ]),
  });
  const switchMarker = "Switch Gateway profile?";
  const switchIndex = switchRun.transcript.lastIndexOf(switchMarker);
  assert.equal(switchIndex >= 0, true);
  const afterSwitch = switchRun.transcript.slice(switchIndex);
  assert.equal(switchRun.transcript.includes(tokenB), false);
  assert.equal(afterSwitch.includes("provider-a"), false, "switched window still exposed the previous provider catalog");
  assert.equal(afterSwitch.includes("a***"), false, "switched window still exposed the previous identity");
  assert.match(afterSwitch, /providers: provider-b/);
  expectNewOriginRequests(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/models", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
  ]);
  guard.assertNoViolations();
  const afterSwitchStore = readVaultStore(vaultFile)["pi.gateway.device.v1"];
  assert.equal(Object.values(afterSwitchStore).some((value) => value === tokenA), false, "previous credential remained after profile switch");
  assert.equal(Object.values(afterSwitchStore).some((value) => value === tokenB), true);

  start = originServer.requests.length;
  const loginLogoutA = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-logout-a"],
    env: piEnv(),
    label: "login-logout-a",
    steps: startupSteps([
      ...loginSteps(tokenA),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "a***@example.invalid", timeoutMs: 4_000 },
    ]),
  });
  assert.equal(loginLogoutA.transcript.includes(tokenA), false);
  expectNewOriginRequests(start, [
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
  ]);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const rpcLogoutA = createRpcSession({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-logout-a"],
    env: piEnv(),
    label: "rpc-logout-a",
  });
  const resumedLogoutStatus = await rpcLogoutA.prompt("/gateway status");
  assert.match(resumedLogoutStatus.notifications.at(-1).message, /providers: provider-a/);
  expectNewOriginRequests(start, [
    { path: "/v1/providers", auth: tokenA },
    { path: "/v1/models", auth: tokenA },
    { path: "/v1/me", auth: tokenA },
    { path: "/v1/providers", auth: tokenA },
  ]);
  start = originServer.requests.length;
  const logoutResult = await rpcLogoutA.prompt("/gateway logout");
  assert.equal(logoutResult.response.success, true);
  assert.match(logoutResult.notifications.at(-1).message, /Gateway disconnected from this PI session; the device credential was not revoked/);
  const afterLogout = await rpcLogoutA.prompt("/gateway status");
  assert.match(afterLogout.notifications.at(-1).message, /Configure a Gateway device credential/);
  for (const type of ["get_state", "get_messages", "get_entries", "get_session_stats"]) {
    const diagnostic = await rpcLogoutA.request({ type });
    assert.equal(diagnostic.success, true);
  }
  await rpcLogoutA.close();
  assert.equal(originServer.requests.length, start, "local logout sent a network request");
  const vaultAfterLogout = readVaultStore(vaultFile)["pi.gateway.device.v1"];
  assert.equal(Object.values(vaultAfterLogout).some((value) => value === tokenA), false);
  assert.equal(Object.values(vaultAfterLogout).some((value) => value === tokenB), true);
  guard.assertNoViolations();

  start = originServer.requests.length;
  const rpcScope = createRpcSession({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-b"],
    env: piEnv(),
    label: "rpc-scope",
  });
  const statusB = await rpcScope.prompt("/gateway status");
  assert.match(statusB.notifications.at(-1).message, /providers: provider-b/);
  assert.equal(statusB.notifications.at(-1).message.includes("a***"), false);
  originServer.setIntercept((record) => record.url === "/v1/me"
    ? {
      status: 403,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: { code: "forbidden", message: "synthetic-private-forbidden-detail", retryable: false } }),
    }
    : undefined);
  const forbidden = await rpcScope.prompt("/gateway status");
  assert.match(forbidden.notifications.at(-1).message, /not authorized for this Gateway operation/);
  assert.match(forbidden.notifications.at(-1).message, /\[forbidden\]/);
  assert.equal(JSON.stringify(forbidden.notifications).includes("synthetic-private-forbidden-detail"), false);
  originServer.clearIntercept();
  assert.equal(JSON.stringify(readVaultStore(vaultFile)).includes(tokenB), true);
  originServer.setIntercept((record) => record.url === "/v1/me"
    ? {
      status: 503,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: { code: "unavailable", message: "synthetic-private-outage-detail", retryable: true } }),
    }
    : undefined);
  const unavailableStatus = await rpcScope.prompt("/gateway status");
  assert.match(unavailableStatus.notifications.at(-1).message, /temporarily unavailable/);
  assert.match(unavailableStatus.notifications.at(-1).message, /\[unavailable\]/);
  assert.equal(JSON.stringify(unavailableStatus.notifications).includes("synthetic-private-outage-detail"), false);
  originServer.clearIntercept();
  const recoveredStatus = await rpcScope.prompt("/gateway status");
  assert.match(recoveredStatus.notifications.at(-1).message, /providers: provider-b/);
  expectNewOriginRequests(start, [
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/models", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/me", auth: tokenB },
    { path: "/v1/providers", auth: tokenB },
  ]);
  await rpcScope.close();
  guard.assertNoViolations();

  start = originServer.requests.length;
  const loginRevoke = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-revoke"],
    env: piEnv(),
    label: "login-revoke",
    steps: startupSteps([
      ...loginSteps(tokenD),
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "d***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway status\r" },
      { waitFor: "providers: provider-d", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(loginRevoke.transcript.includes(tokenD), false);
  expectNewOriginRequests(start, [
    { path: "/v1/me", auth: tokenD },
    { path: "/v1/providers", auth: tokenD },
    { path: "/v1/models", auth: tokenD },
    { path: "/v1/me", auth: tokenD },
    { path: "/v1/providers", auth: tokenD },
  ]);
  guard.assertNoViolations();
  simulator.revoke(tokenD);

  start = originServer.requests.length;
  const rpcRevoke = createRpcSession({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-revoke"],
    env: piEnv(),
    label: "rpc-revoke",
  });
  const revokedState = await rpcRevoke.request({ type: "get_state" });
  assert.equal(revokedState.data.sessionId, "synthetic-session-revoke");
  assert.equal(revokedState.data.messageCount, 1);
  const revokedStatus = await rpcRevoke.prompt("/gateway status");
  assert.match(revokedStatus.notifications.at(-1).message, /Configure a Gateway device credential/);
  expectNewOriginRequests(start, [{ path: "/v1/providers", auth: tokenD }]);
  assert.equal(Object.values(readVaultStore(vaultFile)["pi.gateway.device.v1"] ?? {}).some((value) => value === tokenD), false);
  const disconnectedStatus = await rpcRevoke.prompt("/gateway status");
  assert.match(disconnectedStatus.notifications.at(-1).message, /Configure a Gateway device credential/);
  assert.equal(originServer.requests.length, start + 1);
  await rpcRevoke.close();
  guard.assertNoViolations();

  start = originServer.requests.length;
  const ephemeralRun = await runTui({
    extensionPath: vaultExtensionPath,
    args: ["--session-id", "synthetic-session-ephemeral"],
    env: piEnv({ PI_GATEWAY_TEST_VAULT_KIND: "native" }),
    label: "ephemeral-native-vault",
    steps: startupSteps([
      { send: "/gateway login\r" },
      { waitFor: "Native Gateway credential storage is unavailable", timeoutMs: 8_000 },
      { send: "/gateway login --ephemeral\r" },
      ...destinationConfirmSteps(),
      { waitFor: "Gateway device credential", timeoutMs: 8_000 },
      { send: tokenE, pauseMs: 350 },
      { waitFor: "•", timeoutMs: 4_000 },
      { send: "\r", pauseMs: 250 },
      { waitFor: "Use an ephemeral Gateway session?", timeoutMs: 6_000 },
      { send: "\r", pauseMs: 300 },
      { waitFor: "Connected to ", timeoutMs: 12_000 },
      { waitFor: "e***@example.invalid", timeoutMs: 4_000 },
      { send: "/gateway status\r" },
      { waitFor: "providers: provider-e", timeoutMs: 8_000 },
    ]),
  });
  assert.equal(ephemeralRun.transcript.includes(tokenE), false);
  assert.match(ephemeralRun.transcript, /Native Gateway credential storage is unavailable\. Use \/gateway login --ephemeral/);
  expectNewOriginRequests(start, [
    { path: "/v1/me", auth: tokenE },
    { path: "/v1/providers", auth: tokenE },
    { path: "/v1/models", auth: tokenE },
    { path: "/v1/me", auth: tokenE },
    { path: "/v1/providers", auth: tokenE },
  ]);
  guard.assertNoViolations();
  assert.equal(JSON.stringify(readVaultStore(vaultFile)).includes(tokenE), false);

  start = originServer.requests.length;
  const rpcEphemeral = createRpcSession({
    extensionPath: defaultExtensionPath,
    args: ["--session-id", "synthetic-session-ephemeral"],
    env: piEnv(),
    label: "rpc-ephemeral-restart",
  });
  const ephemeralRestart = await rpcEphemeral.prompt("/gateway status");
  assert.match(ephemeralRestart.notifications.at(-1).message, /Native Gateway credential storage is unavailable/);
  assert.equal(originServer.requests.length, start, "ephemeral session unexpectedly persisted across restart");
  await rpcEphemeral.close();
  guard.assertNoViolations();

  assertGatewaySettingsUnchanged(sandbox, settingsSnapshot);
  assert.equal(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"), seededAuth);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).theme, "dark");
  assert.equal(fs.existsSync(path.join(sandbox, "home", ".pi")), false, "the suite touched ~/.pi");
  for (const { label, transcript } of transcripts) assertNoSecrets(transcript, `TUI transcript ${label}`);
  for (const entry of originOutputs) {
    assertNoSecrets(entry.stdout, `${entry.label} RPC stdout`);
    assertNoSecrets(entry.stderr, `${entry.label} RPC stderr`);
  }
  for (const file of listFiles(path.join(agentDir, "sessions"))) {
    assertNoSecrets(fs.readFileSync(file, "utf8"), `session history ${path.basename(file)}`);
  }
  for (const record of originServer.requests) {
    assert.equal(["/v1/me", "/v1/providers", "/v1/models"].includes(record.url), true, `unexpected Gateway endpoint: ${record.url}`);
    assert.match(record.authorization ?? "", /^Bearer synthetic-/);
    assert.notEqual(record.authorization, `Bearer ${originKeySentinel}`);
    assert.notEqual(record.authorization, `Bearer ${personalSentinel}`);
  }
  console.log("gateway TUI/RPC smoke: PASS");
} finally {
  await originServer.close();
}
