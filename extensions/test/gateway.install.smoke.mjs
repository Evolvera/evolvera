import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnvironment, establishIsolation, networkGuardEnvironment, sandboxRoot } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const connectorScript = path.join(repoRoot, "scripts/gateway-connector.mjs");
const ptyDriverPath = path.join(repoRoot, "extensions/test/lib/pty-session.py");
const sourceConnectorDir = path.join(repoRoot, "extensions/gateway");
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const piCliPath = path.join(sdkRoot, "dist/bundle/cli.js");
const jiti = await createSdkJiti(import.meta.url);
const { parseGatewayOrigin } = await jiti.import(path.join(sourceConnectorDir, "origin.ts"));
const profileFormat = await import(pathToFileURL(path.join(sourceConnectorDir, "profile-format.mjs")).href);
const guard = networkGuardEnvironment(sandbox);
const baseEnv = {
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: path.join(sandbox, "home"),
  TMPDIR: path.join(sandbox, "tmp"),
  LANG: "C.UTF-8",
};
const SECRETS = ["synthetic-install-openai-key", "synthetic-install-personal-session"];

function assertNoSecrets(value, context) {
  for (const secret of SECRETS) assert.equal(value.includes(secret), false, `${context} contains a synthetic secret`);
}

function snapshotTree(root) {
  const entries = [];
  if (!fs.existsSync(root)) return entries;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(root, absolute);
      if (entry.isDirectory()) {
        entries.push([relative, "directory", ""]);
        pending.push(absolute);
      } else if (entry.isSymbolicLink()) {
        entries.push([relative, "symlink", fs.readlinkSync(absolute)]);
      } else if (entry.isFile()) {
        const stat = fs.statSync(absolute);
        entries.push([relative, "file", hashFile(absolute), stat.mode & 0o777]);
      }
    }
  }
  return entries.sort((left, right) => left[0].localeCompare(right[0]));
}

function hashFile(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function listInstalledFiles(root) {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  }
  return files;
}

function runConnector(args, options = {}) {
  const result = spawnSync(process.execPath, [connectorScript, ...args], {
    cwd: sandbox,
    encoding: "utf8",
    env: { ...baseEnv, ...(options.env ?? {}) },
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, `connector ${args.join(" ")}: ${result.error?.message ?? ""}`);
  return result;
}

function runProcess(command, args, { env, timeoutMs = 40_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

function runProcessWithInput(command, args, { env, input, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: sandbox, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(input);
  });
}

async function runConnectorPty(args, { env = baseEnv, steps, label }) {
  const transcriptPath = path.join(sandbox, `install-pty-${label}.log`);
  const config = {
    argv: [process.execPath, connectorScript, ...args],
    cwd: sandbox,
    env,
    transcript: transcriptPath,
    steps,
    exitTimeoutMs: 6_000,
  };
  const driver = await runProcessWithInput("python3", [ptyDriverPath], {
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: path.join(sandbox, "home"),
      TMPDIR: path.join(sandbox, "tmp"),
      LANG: "C.UTF-8",
    },
    input: JSON.stringify(config),
    timeoutMs: 30_000,
  });
  let parsed;
  try {
    parsed = JSON.parse(driver.stdout.trim());
  } catch {
    throw new Error(`${label}: invalid pty driver output: ${driver.stdout} ${driver.stderr}`);
  }
  const transcript = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
  return { ...parsed, transcript };
}

function createRpcSession({ agentDir, sessionId, label }) {
  const child = spawn(process.execPath, [
    piCliPath, "--mode", "rpc", "--offline",
    "--no-mcp", "--no-tools", "--no-skills", "--no-context-files", "--no-prompt-templates",
    "--session-id", sessionId,
  ], {
    cwd: sandbox,
    env: { ...cleanEnvironment(sandbox), PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", ...guard.env },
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

  function request(payload, timeoutMs = 20_000) {
    const id = payload.id ?? `install-request-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label}: RPC ${payload.type} timed out. ${stderrText.slice(-800)}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  async function prompt(message) {
    const start = records.length;
    const response = await request({ type: "prompt", message });
    const notifications = records.slice(start)
      .filter((record) => record.type === "extension_ui_request" && record.method === "notify")
      .map((record) => record.message);
    return { response, notifications };
  }

  async function close() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const force = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3_000);
      await exited;
      clearTimeout(force);
    }
    assertNoSecrets(stdoutText, `${label} stdout`);
    assertNoSecrets(stderrText, `${label} stderr`);
    return { stdoutText, stderrText, records };
  }

  return { request, prompt, close };
}

try {
  const sourceSnapshot = snapshotTree(sourceConnectorDir);
  assert.ok(sourceSnapshot.some(([relative]) => relative === "index.ts"));
  assert.ok(sourceSnapshot.some(([relative]) => relative === "vault.swift"));
  assert.ok(sourceSnapshot.some(([relative]) => relative === "corporate-profile.ts"));
  assert.ok(sourceSnapshot.some(([relative]) => relative === "profile-format.mjs"));

  const agentDir = path.join(sandbox, "installed-agent");
  const extensionsDir = path.join(agentDir, "extensions");
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ theme: "install-dark" }, null, 2)}\n`);
  fs.writeFileSync(path.join(agentDir, "auth.json"), `${JSON.stringify({ openai: { type: "api_key", key: SECRETS[0] } }, null, 2)}\n`);
  fs.writeFileSync(path.join(agentDir, "unrelated.txt"), `${SECRETS[1]}\n`);
  fs.writeFileSync(path.join(extensionsDir, "user-custom.ts"), "export default function custom() {}\n");
  const unrelatedBefore = snapshotTree(path.join(sandbox, "installed-agent"));
  const unrelatedFiles = unrelatedBefore.filter(([relative]) => !relative.startsWith("extensions/gateway/"));

  // Install, then reinstall and update: the installed connector tree is reproducible and replaces stale modules.
  const firstInstall = runConnector(["install", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.equal(firstInstall.status, 0, firstInstall.stderr);
  const installedManagement = path.join(extensionsDir, "gateway");
  assert.deepEqual(snapshotTree(installedManagement), sourceSnapshot, "installed connector tree differs from the checkout");
  const afterFirstInstall = snapshotTree(agentDir);
  for (const entry of unrelatedFiles) {
    assert.deepEqual(afterFirstInstall.find((item) => item[0] === entry[0]), entry, `install changed unrelated entry ${entry[0]}`);
  }
  const secondInstall = runConnector(["install", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.equal(secondInstall.status, 0, secondInstall.stderr);
  assert.deepEqual(snapshotTree(installedManagement), sourceSnapshot, "reinstall changed the connector tree");
  assert.deepEqual(snapshotTree(agentDir), afterFirstInstall, "reinstall changed unrelated configuration");
  fs.writeFileSync(path.join(installedManagement, "stale-module.ts"), "stale\n");
  fs.writeFileSync(path.join(installedManagement, "contract.ts"), "stale contract\n");
  const updateInstall = runConnector(["install", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.equal(updateInstall.status, 0, updateInstall.stderr);
  assert.deepEqual(snapshotTree(installedManagement), sourceSnapshot, "update left stale modules or did not restore sources");
  assert.equal(fs.existsSync(path.join(installedManagement, "stale-module.ts")), false);
  assert.equal(fs.readdirSync(extensionsDir).filter((name) => name.startsWith(".gateway-")).length, 0, "staging directories remained");
  const strayFile = path.join(extensionsDir, "gateway.ts");
  fs.writeFileSync(strayFile, "export default function duplicate() {}\n");
  const conflictInstall = runConnector(["install", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.notEqual(conflictInstall.status, 0, "a concurrent connector copy was not rejected");
  assert.match(conflictInstall.stderr, /concurrent Gateway connector copy/);
  assert.match(conflictInstall.stderr, /Remove that file and rerun the installer/);
  assert.deepEqual(snapshotTree(installedManagement), sourceSnapshot, "conflicting install mutated the connector tree");
  fs.rmSync(strayFile, { force: true });

  // Default install must not create a corporate profile; the explicit profile has validated destinations.
  const profileFile = path.join(agentDir, "gateway", "corporate-profile.json");
  const markerFile = path.join(agentDir, "gateway", "corporate-profile.marker");
  assert.equal(fs.existsSync(profileFile), false, "default install created a corporate profile");
  for (const invalid of [
    "http://gateway.synthetic.invalid",
    "https://gateway.synthetic.invalid/path",
    "https://gateway.synthetic.invalid?query=1",
    "https://user:pass@gateway.synthetic.invalid",
    "https://127.0.0.1",
    "https://localhost",
    "https://10.0.0.1",
    "not-a-url",
  ]) {
    const rejected = runConnector(["profile", "--set", invalid, "--repo", repoRoot, "--agent-dir", agentDir]);
    assert.notEqual(rejected.status, 0, `invalid destination accepted: ${invalid}`);
    assert.equal(fs.existsSync(profileFile), false, `invalid destination wrote a profile: ${invalid}`);
  }
  const notAllowed = runConnector(["profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", agentDir], {
    env: { PI_GATEWAY_ALLOWED_ORIGINS: "https://other.synthetic.invalid" },
  });
  assert.notEqual(notAllowed.status, 0);
  assert.equal(fs.existsSync(profileFile), false);
  const validateOnly = runConnector([
    "profile", "--set", "https://gateway.synthetic.invalid", "--validate-only", "--repo", repoRoot, "--agent-dir", agentDir,
  ]);
  assert.equal(validateOnly.status, 0, validateOnly.stderr);
  assert.equal(fs.existsSync(profileFile), false, "--validate-only wrote the profile");
  const hostRefusalDir = path.join(sandbox, "host-refusal-agent");
  const fakeVersionHost = path.join(sandbox, "fake-host-version");
  fs.mkdirSync(fakeVersionHost, { recursive: true });
  fs.writeFileSync(path.join(fakeVersionHost, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "2.0.0" }));
  const refusedVersion = runConnector(["profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", hostRefusalDir, "--pi-package", fakeVersionHost]);
  assert.notEqual(refusedVersion.status, 0, "an incompatible PI host accepted a corporate profile");
  assert.match(refusedVersion.stderr, /outside the verified compatible range/);
  assert.equal(fs.existsSync(path.join(hostRefusalDir, "gateway")), false, "an incompatible host accepted a corporate profile");
  const fakeNoHooksHost = path.join(sandbox, "fake-host-no-hooks");
  fs.mkdirSync(path.join(fakeNoHooksHost, "dist/core/extensions"), { recursive: true });
  fs.writeFileSync(path.join(fakeNoHooksHost, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.0" }));
  fs.writeFileSync(path.join(fakeNoHooksHost, "dist/core/extensions/runner.js"), "export {};\n");
  const refusedHooks = runConnector(["profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", hostRefusalDir, "--pi-package", fakeNoHooksHost]);
  assert.notEqual(refusedHooks.status, 0, "a PI host without blocking hooks accepted a corporate profile");
  assert.match(refusedHooks.stderr, /does not expose the input and compaction hooks/);
  assert.equal(fs.existsSync(path.join(hostRefusalDir, "gateway")), false);
  const refusedNoPackage = runConnector(["profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", hostRefusalDir]);
  assert.notEqual(refusedNoPackage.status, 0, "a corporate profile was accepted without verifying the PI host package");
  assert.match(refusedNoPackage.stderr, /host package directory was not provided/);
  assert.equal(fs.existsSync(path.join(hostRefusalDir, "gateway")), false);

  const setProfile = runConnector(["profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot]);
  assert.equal(setProfile.status, 0, setProfile.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(profileFile, "utf8")), { version: 1, origin: "https://gateway.synthetic.invalid" });
  assert.equal(fs.statSync(profileFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(profileFile)).mode & 0o777, 0o700);
  const markerHash = (origin) => createHash("sha256").update(origin).digest("hex");
  assert.deepEqual(JSON.parse(fs.readFileSync(markerFile, "utf8")), {
    version: 1, configured: true, originHash: markerHash("https://gateway.synthetic.invalid"),
  });
  assert.equal(fs.statSync(markerFile).mode & 0o777, 0o600);
  const profileSnapshot = fs.readFileSync(profileFile, "utf8");
  const markerSnapshot = fs.readFileSync(markerFile, "utf8");
  const profileTree = snapshotTree(agentDir);
  const reinstallWithProfile = runConnector(["install", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.equal(reinstallWithProfile.status, 0, reinstallWithProfile.stderr);
  assert.equal(fs.readFileSync(profileFile, "utf8"), profileSnapshot, "reinstall changed the operator corporate profile");
  assert.equal(fs.readFileSync(markerFile, "utf8"), markerSnapshot, "reinstall changed the corporate mode marker");
  assert.deepEqual(snapshotTree(agentDir), profileTree, "reinstall changed unrelated configuration or left stale files");
  const unrelatedWithProfile = snapshotTree(agentDir).filter(([relative]) => !relative.startsWith("gateway/"));
  for (const entry of unrelatedFiles) {
    assert.deepEqual(unrelatedWithProfile.find((item) => item[0] === entry[0]), entry, `profile changed unrelated entry ${entry[0]}`);
  }
  for (const [, , digest] of snapshotTree(installedManagement)) assert.equal(String(digest).length, 64);
  for (const file of listInstalledFiles(installedManagement)) {
    assertNoSecrets(fs.readFileSync(file, "utf8"), `installed connector file ${path.basename(file)}`);
  }
  assertNoSecrets(firstInstall.stdout + firstInstall.stderr + secondInstall.stdout + updateInstall.stdout, "installer output");

  const switchingOrigin = "https://gateway2.synthetic.invalid";
  const currentProfileBytes = () => [
    fs.existsSync(profileFile) ? fs.readFileSync(profileFile, "utf8") : null,
    fs.existsSync(markerFile) ? fs.readFileSync(markerFile, "utf8") : null,
  ];
  const beforeSwitch = currentProfileBytes();
  const fakePi = path.join(sandbox, "pi");
  fs.symlinkSync(process.execPath, fakePi);
  const parentScript = `const { spawnSync } = require("node:child_process");
const result = spawnSync(process.execPath, ${JSON.stringify([connectorScript, "profile", "--set", switchingOrigin, "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot])}, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);`;
  const parentPiRefusal = spawnSync(fakePi, ["-e", parentScript], { cwd: sandbox, encoding: "utf8", env: baseEnv, timeout: 20_000 });
  assert.notEqual(parentPiRefusal.status, 0, "a PI parent process changed the corporate profile");
  assert.match(parentPiRefusal.stderr, /parent process is PI/);
  assert.deepEqual(currentProfileBytes(), beforeSwitch, "a PI parent process changed the corporate profile");

  const switchNoTty = runConnector(["profile", "--set", switchingOrigin, "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot]);
  assert.notEqual(switchNoTty.status, 0, "a switch without a TTY was accepted");
  assert.match(switchNoTty.stderr, /without an interactive terminal/);
  assert.deepEqual(currentProfileBytes(), beforeSwitch, "a non-interactive switch changed the corporate profile");
  const replacePhrase = `REPLACE GATEWAY PROFILE https://gateway.synthetic.invalid WITH ${switchingOrigin}`;
  const switchWrongPhrase = await runConnectorPty(["profile", "--set", switchingOrigin, "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot], {
    label: "switch-wrong-phrase",
    steps: [
      { waitFor: "REPLACE GATEWAY PROFILE https://gateway.synthetic.invalid WITH", timeoutMs: 6000 },
      { send: `${replacePhrase} extra\r`, pauseMs: 100 },
      { waitFor: "Confirmation phrase did not match", timeoutMs: 6000 },
    ],
  });
  assert.notEqual(switchWrongPhrase.exitCode, 0, "a wrong confirmation phrase switched the profile");
  assert.deepEqual(currentProfileBytes(), beforeSwitch, "a wrong confirmation phrase changed the corporate profile");
  const switchInPiEnv = await runConnectorPty(["profile", "--set", switchingOrigin, "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot], {
    label: "switch-in-pi-session",
    env: { ...baseEnv, PI_GATEWAY_DELEGATION: "a".repeat(64) },
    steps: [{ waitFor: "inside a PI session", timeoutMs: 6000 }],
  });
  assert.notEqual(switchInPiEnv.exitCode, 0, "a PI session delegation environment switched the profile");
  assert.match(switchInPiEnv.transcript, /PI_GATEWAY_DELEGATION/);
  assert.deepEqual(currentProfileBytes(), beforeSwitch, "a PI session env changed the corporate profile");
  const switchSuccess = await runConnectorPty(["profile", "--set", switchingOrigin, "--repo", repoRoot, "--agent-dir", agentDir, "--pi-package", sdkRoot], {
    label: "switch-confirmed",
    steps: [
      { waitFor: "REPLACE GATEWAY PROFILE https://gateway.synthetic.invalid WITH", timeoutMs: 6000 },
      { send: `${replacePhrase}\r` },
    ],
  });
  assert.equal(switchSuccess.exitCode, 0, `confirmed switch failed: ${switchSuccess.transcript}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(profileFile, "utf8")), { version: 1, origin: switchingOrigin });
  assert.deepEqual(JSON.parse(fs.readFileSync(markerFile, "utf8")), {
    version: 1, configured: true, originHash: markerHash(switchingOrigin),
  });
  const afterSwitch = currentProfileBytes();

  const clearNoTty = runConnector(["profile", "--clear", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.notEqual(clearNoTty.status, 0, "clear without a TTY was accepted");
  assert.match(clearNoTty.stderr, /without an interactive terminal/);
  assert.deepEqual(currentProfileBytes(), afterSwitch, "non-interactive clear changed the corporate profile");
  const clearPhrase = `CLEAR GATEWAY PROFILE ${switchingOrigin}`;
  const clearWrongPhrase = await runConnectorPty(["profile", "--clear", "--repo", repoRoot, "--agent-dir", agentDir], {
    label: "clear-wrong-phrase",
    steps: [
      { waitFor: clearPhrase, timeoutMs: 6000 },
      { send: "CLEAR GATEWAY PROFILE https://gateway.synthetic.invalid\r", pauseMs: 100 },
      { waitFor: "Confirmation phrase did not match", timeoutMs: 6000 },
    ],
  });
  assert.notEqual(clearWrongPhrase.exitCode, 0, "a wrong confirmation phrase cleared the profile");
  assert.deepEqual(currentProfileBytes(), afterSwitch, "a wrong confirmation phrase changed the corporate profile");
  const clearInPiEnv = await runConnectorPty(["profile", "--clear", "--repo", repoRoot, "--agent-dir", agentDir], {
    label: "clear-in-pi-session",
    env: { ...baseEnv, PI_SESSION_ID: "synthetic-session" },
    steps: [{ waitFor: "inside a PI session", timeoutMs: 6000 }],
  });
  assert.notEqual(clearInPiEnv.exitCode, 0, "a PI session environment cleared the profile");
  assert.match(clearInPiEnv.transcript, /PI_SESSION_ID/);
  assert.deepEqual(currentProfileBytes(), afterSwitch, "a PI session env changed the corporate profile");
  const clearSuccess = await runConnectorPty(["profile", "--clear", "--repo", repoRoot, "--agent-dir", agentDir], {
    label: "clear-confirmed",
    steps: [
      { waitFor: clearPhrase, timeoutMs: 6000 },
      { send: `${clearPhrase}\r` },
    ],
  });
  assert.equal(clearSuccess.exitCode, 0, `confirmed clear failed: ${clearSuccess.transcript}`);
  assert.equal(fs.existsSync(profileFile), false);
  assert.equal(fs.existsSync(markerFile), false, "the corporate mode marker survived an authorized clear");
  const clearSecond = runConnector(["profile", "--clear", "--repo", repoRoot, "--agent-dir", agentDir]);
  assert.equal(clearSecond.status, 0, clearSecond.stderr);

  for (const file of ["install.sh", "install.ps1"]) {
    const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
    assert.match(text, /gateway-connector\.mjs/);
    assert.match(text, /install-gateway|conector Gateway/);
    assert.match(text, /--repo/);
    assert.match(text, /--agent-dir/);
    assert.match(text, /profile --set/);
    assert.match(text, /profile --clear/);
    assert.match(text, /--pi-package/);
  }
  assert.match(fs.readFileSync(path.join(repoRoot, "install.sh"), "utf8"), /--gateway-profile/);
  assert.match(fs.readFileSync(path.join(repoRoot, "install.sh"), "utf8"), /--clear-gateway-profile/);
  assert.match(fs.readFileSync(path.join(repoRoot, "install.ps1"), "utf8"), /-GatewayProfile/);
  assert.match(fs.readFileSync(path.join(repoRoot, "install.ps1"), "utf8"), /-ClearGatewayProfile/);
  assert.match(fs.readFileSync(path.join(repoRoot, "install.ps1"), "utf8"), /UserInteractive/);
  assert.match(fs.readFileSync(path.join(repoRoot, "install.ps1"), "utf8"), /IsInputRedirected/);
  const shellSyntax = spawnSync("bash", ["-n", path.join(repoRoot, "install.sh")], { encoding: "utf8" });
  assert.equal(shellSyntax.status, 0, shellSyntax.stderr || "install.sh syntax failed");
  const shellEnv = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: path.join(sandbox, "shell-home"),
    TMPDIR: path.join(sandbox, "tmp"),
    LANG: "C.UTF-8",
  };
  fs.mkdirSync(shellEnv.HOME, { recursive: true });
  const missingValue = spawnSync("bash", [path.join(repoRoot, "install.sh"), "--gateway-profile"], { encoding: "utf8", env: shellEnv });
  assert.notEqual(missingValue.status, 0);
  assert.match(missingValue.stderr, /--gateway-profile exige uma origem HTTPS/);
  for (const invalidOrigin of ["http://gateway.synthetic.invalid", "https://127.0.0.1", "https://localhost"]) {
    const rejectedShell = spawnSync("bash", [path.join(repoRoot, "install.sh"), "--gateway-profile", invalidOrigin], {
      encoding: "utf8", env: shellEnv, timeout: 15_000,
    });
    assert.notEqual(rejectedShell.status, 0, `install.sh accepted invalid corporate destination ${invalidOrigin}`);
    assert.equal(rejectedShell.stdout.includes("Setup completo"), false);
  }
  assert.equal(fs.existsSync(path.join(shellEnv.HOME, ".pi")), false, "a rejected corporate destination mutated the runtime");

  const preflightHome = path.join(sandbox, "preflight-home");
  const preflightAgent = path.join(preflightHome, ".pi", "agent");
  fs.mkdirSync(path.join(preflightAgent, "gateway"), { recursive: true });
  const preflightOrigin = "https://gateway.synthetic.invalid";
  profileFormat.writeGatewayCorporateProfileFile(path.join(preflightAgent, "gateway", "corporate-profile.json"), preflightOrigin);
  profileFormat.writeGatewayCorporateMarkerFile(path.join(preflightAgent, "gateway", "corporate-profile.marker"), profileFormat.gatewayCorporateOriginHash(preflightOrigin));
  fs.writeFileSync(path.join(preflightAgent, "settings.json"), `${JSON.stringify({ theme: "preflight" })}\n`);
  const preflightSnapshot = snapshotTree(preflightHome);
  const fakeNodeDir = path.join(sandbox, "fake-node-bin");
  fs.mkdirSync(fakeNodeDir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(fakeNodeDir, "node"));
  const dirnameBinary = spawnSync("sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim();
  assert.ok(dirnameBinary.startsWith("/"), "dirname binary not found");
  fs.symlinkSync(dirnameBinary, path.join(fakeNodeDir, "dirname"));
  const preflightEnv = {
    PATH: fakeNodeDir,
    HOME: preflightHome,
    TMPDIR: path.join(sandbox, "tmp"),
    LANG: "C.UTF-8",
  };
  const bashBinary = "/usr/bin/bash";
  const clearRefusedShell = spawnSync(bashBinary, [path.join(repoRoot, "install.sh"), "--clear-gateway-profile"], { encoding: "utf8", env: preflightEnv, timeout: 15_000 });
  assert.notEqual(clearRefusedShell.status, 0, "install.sh cleared the profile without an interactive terminal");
  assert.match(clearRefusedShell.stderr, /without an interactive terminal/);
  assert.deepEqual(snapshotTree(preflightHome), preflightSnapshot, "a refused install.sh clear mutated the runtime");
  const switchRefusedShell = spawnSync(bashBinary, [path.join(repoRoot, "install.sh"), "--gateway-profile", "https://gateway2.synthetic.invalid"], { encoding: "utf8", env: preflightEnv, timeout: 15_000 });
  assert.notEqual(switchRefusedShell.status, 0, "install.sh switched the profile without an interactive terminal");
  assert.match(switchRefusedShell.stderr, /without an interactive terminal/);
  assert.deepEqual(snapshotTree(preflightHome), preflightSnapshot, "a refused install.sh switch mutated the runtime");
  const sessionRefusedShell = spawnSync(bashBinary, [path.join(repoRoot, "install.sh"), "--clear-gateway-profile"], {
    encoding: "utf8", env: { ...preflightEnv, PI_SESSION_ID: "synthetic-session" }, timeout: 15_000,
  });
  assert.notEqual(sessionRefusedShell.status, 0, "install.sh cleared the profile from a PI session environment");
  assert.match(sessionRefusedShell.stderr, /inside a PI session/);
  assert.deepEqual(snapshotTree(preflightHome), preflightSnapshot, "a PI session env install.sh clear mutated the runtime");

  // Real PI discovers the installed connector once from the agent directory, without an explicit --extension path.
  const discovery = createRpcSession({ agentDir, sessionId: "gateway-install-discovery", label: "install-discovery" });
  try {
    const commands = await discovery.request({ type: "get_commands" });
    assert.equal(commands.success, true);
    const gatewayCommands = (commands.data?.commands ?? []).filter((command) => command.name === "gateway");
    assert.equal(gatewayCommands.length, 1, "installed Gateway connector command was not discovered exactly once");
    const help = await discovery.prompt("/gateway help");
    assert.equal(help.response.success, true);
    assert.equal(help.response.data?.disposition, "handled");
    assert.equal(help.notifications.filter((message) => message.includes("/gateway login —")).length, 1);
    assert.equal(help.notifications.filter((message) => message.includes("/gateway logout —")).length, 1);
    assert.match(help.notifications.at(-1), /\/gateway refresh/);
    assert.match(help.notifications.at(-1), /\/gateway usage/);
    const login = await discovery.prompt("/gateway login");
    assert.match(login.notifications.at(-1), /Run Gateway login from an interactive PI TUI; credentials are never accepted as command arguments/);
    assert.equal(login.notifications.some((message) => /Credential:/.test(message)), false);
    const secondHelp = await discovery.prompt("/gateway help");
    assert.equal(secondHelp.notifications.filter((message) => message.includes("/gateway login —")).length, 1, "repeated invocation duplicated listeners");
    const commandsAfter = await discovery.request({ type: "get_commands" });
    assert.equal((commandsAfter.data?.commands ?? []).filter((command) => command.name === "gateway").length, 1);
  } finally {
    const closed = await discovery.close();
    assertNoSecrets(JSON.stringify(closed.records), "install discovery records");
  }

  const loaded = await (async () => {
    const sdk = await import(pathToFileURL(path.join(sdkRoot, "dist/index.js")).href);
    assert.ok(["1.3.0", "1.4.0", "1.5.0", "1.7.0"].includes(sdk.VERSION), `unsupported local SDK ${sdk.VERSION}`);
    const { loadExtensions } = await import(pathToFileURL(path.join(sdkRoot, "dist/core/extensions/loader.js")).href);
    return loadExtensions([path.join(extensionsDir, "gateway/index.ts")], sandbox);
  })();
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations.length, 1);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations[0].provider.id, "gateway");
  assert.equal(loaded.extensions.flatMap((extension) => [...(extension.commands?.keys?.() ?? [])]).filter((name) => name === "gateway").length, 1);

  {
    const gatewayModule = await jiti.import(path.join(sourceConnectorDir, "index.ts"));
    const fakeAgentDir = path.join(sandbox, "fake-nohook-agent");
    fs.mkdirSync(path.join(fakeAgentDir, "gateway"), { recursive: true });
    const fakeProfileFile = path.join(fakeAgentDir, "gateway", "corporate-profile.json");
    const fakeMarkerFile = path.join(fakeAgentDir, "gateway", "corporate-profile.marker");
    profileFormat.writeGatewayCorporateProfileFile(fakeProfileFile, "https://gateway.synthetic.invalid");
    profileFormat.writeGatewayCorporateMarkerFile(fakeMarkerFile, profileFormat.gatewayCorporateOriginHash("https://gateway.synthetic.invalid"));
    const fakeVault = { async read() { return undefined; }, async write() {}, async remove() {} };
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
    const captured = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => { captured.push(String(chunk)); return true; };
    try {
      gatewayModule.createGatewayExtension({ vault: fakeVault, hostVersion: "2.0.0" })({});
      assert.match(captured.join(""), /Gateway connector error:/);
      assert.match(captured.join(""), /Blocking hooks are unavailable on this PI host/);
      assert.match(captured.join(""), /--clear-gateway-profile/);
      captured.length = 0;
      const hooks = new Map();
      const partialPi = { on(event, handler) { hooks.set(event, handler); } };
      gatewayModule.createGatewayExtension({ vault: fakeVault, hostVersion: "2.0.0" })(partialPi);
      assert.equal(typeof hooks.get("input"), "function");
      assert.equal(typeof hooks.get("session_before_compact"), "function");
      assert.deepEqual(hooks.get("input")({}, {}), { action: "handled" });
      assert.deepEqual(hooks.get("session_before_compact")({}, {}), { cancel: true });
      assert.match(captured.join(""), /Gateway connector error:/);
      assert.match(captured.join(""), /corporate Gateway profile is configured/);
      const gatewayIndex = fs.readFileSync(path.join(sourceConnectorDir, "index.ts"), "utf8");
      assert.equal(gatewayIndex.includes("removeGatewayCorporateProfile"), false, "the PI agent exposes clearing the operator profile");
      assert.equal(gatewayIndex.includes("writeGatewayCorporateProfile"), false, "the PI agent exposes switching the operator profile");
    } finally {
      process.stderr.write = originalWrite;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  }

  // Local reversible rehearsal in fresh directories with isolated executable, HOME, agent directory, and vault.
  const rehearsalRoot = path.join(sandbox, "rehearsal");
  const rehearsalHome = path.join(rehearsalRoot, "home");
  const rehearsalAgent = path.join(rehearsalRoot, "agent");
  const rehearsalVault = path.join(rehearsalRoot, "vault.json");
  fs.mkdirSync(path.join(rehearsalAgent, "extensions"), { recursive: true });
  fs.mkdirSync(rehearsalHome, { recursive: true });
  fs.mkdirSync(path.join(rehearsalRoot, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(rehearsalAgent, "settings.json"), `${JSON.stringify({ theme: "rehearsal" }, null, 2)}\n`);
  fs.writeFileSync(rehearsalVault, JSON.stringify({ "pi.gateway.device.v1": {} }));
  const rehearsalEnv = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: rehearsalHome,
    TMPDIR: path.join(rehearsalRoot, "tmp"),
    PI_CODING_AGENT_DIR: rehearsalAgent,
    LANG: "C.UTF-8",
  };
  const rehearsalBefore = snapshotTree(rehearsalAgent);
  const rehearsalInstall = spawnSync(process.execPath, [connectorScript, "install", "--repo", repoRoot, "--agent-dir", rehearsalAgent], {
    cwd: rehearsalRoot, encoding: "utf8", env: rehearsalEnv, timeout: 30_000,
  });
  assert.equal(rehearsalInstall.status, 0, rehearsalInstall.stderr);
  const rehearsalProfile = spawnSync(process.execPath, [
    connectorScript, "profile", "--set", "https://gateway.synthetic.invalid", "--repo", repoRoot, "--agent-dir", rehearsalAgent, "--pi-package", sdkRoot,
  ], { cwd: rehearsalRoot, encoding: "utf8", env: rehearsalEnv, timeout: 30_000 });
  assert.equal(rehearsalProfile.status, 0, rehearsalProfile.stderr);
  assert.deepEqual(snapshotTree(path.join(rehearsalAgent, "extensions/gateway")), sourceSnapshot);
  const rehearsalProfileFile = path.join(rehearsalAgent, "gateway/corporate-profile.json");
  const rehearsalMarkerFile = path.join(rehearsalAgent, "gateway/corporate-profile.marker");
  assert.ok(fs.existsSync(rehearsalProfileFile));
  assert.deepEqual(JSON.parse(fs.readFileSync(rehearsalMarkerFile, "utf8")), {
    version: 1, configured: true, originHash: createHash("sha256").update("https://gateway.synthetic.invalid").digest("hex"),
  });
  const rehearsalProfileBytes = fs.readFileSync(rehearsalProfileFile, "utf8");
  const rehearsalMarkerBytes = fs.readFileSync(rehearsalMarkerFile, "utf8");
  const rehearsalReinstall = spawnSync(process.execPath, [
    connectorScript, "install", "--repo", repoRoot, "--agent-dir", rehearsalAgent,
  ], { cwd: rehearsalRoot, encoding: "utf8", env: rehearsalEnv, timeout: 30_000 });
  assert.equal(rehearsalReinstall.status, 0, rehearsalReinstall.stderr);
  assert.deepEqual(snapshotTree(path.join(rehearsalAgent, "extensions/gateway")), sourceSnapshot, "rehearsal reinstall was not idempotent");
  assert.equal(fs.readFileSync(rehearsalProfileFile, "utf8"), rehearsalProfileBytes, "rehearsal reinstall changed the profile");
  assert.equal(fs.readFileSync(rehearsalMarkerFile, "utf8"), rehearsalMarkerBytes, "rehearsal reinstall changed the marker");
  assert.equal(fs.readFileSync(rehearsalVault, "utf8").includes("synthetic"), false);
  // Return to the previous state in the fresh directories; clearing needs the operator confirmation phrase on a TTY.
  const rehearsalProfileClear = await runConnectorPty(["profile", "--clear", "--repo", repoRoot, "--agent-dir", rehearsalAgent], {
    env: rehearsalEnv,
    label: "rehearsal-clear",
    steps: [
      { waitFor: "CLEAR GATEWAY PROFILE https://gateway.synthetic.invalid", timeoutMs: 6000 },
      { send: "CLEAR GATEWAY PROFILE https://gateway.synthetic.invalid\r" },
    ],
  });
  assert.equal(rehearsalProfileClear.exitCode, 0, `rehearsal clear failed: ${rehearsalProfileClear.transcript}`);
  assert.equal(fs.existsSync(rehearsalProfileFile), false);
  assert.equal(fs.existsSync(rehearsalMarkerFile), false);
  fs.rmSync(path.join(rehearsalAgent, "extensions/gateway"), { recursive: true, force: true });
  fs.rmSync(path.join(rehearsalAgent, "gateway"), { recursive: true, force: true });
  assert.deepEqual(snapshotTree(rehearsalAgent), rehearsalBefore, "rehearsal return did not restore the original state");

  const sha = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
  assert.equal(sha.status, 0, "could not read the PI checkout SHA");
  const piSha = sha.stdout.trim();
  assert.match(piSha, /^[0-9a-f]{40}$/);
  const sdkManifest = JSON.parse(fs.readFileSync(path.join(sdkRoot, "package.json"), "utf8"));
  const piVersion = String(sdkManifest.version);
  assert.match(piVersion, /^\d+\.\d+\.\d+$/);
  const descriptor = runConnector(["descriptor", "--repo", repoRoot]);
  assert.equal(descriptor.status, 0, descriptor.stderr);
  const descriptorValue = JSON.parse(descriptor.stdout);
  assert.equal(descriptorValue.contractVersion, "v1");
  assert.equal(descriptorValue.apiPrefix, "/v1");
  assert.equal(descriptorValue.providerId, "gateway");
  assert.equal(parseGatewayOrigin("https://gateway.synthetic.invalid").origin, "https://gateway.synthetic.invalid");
  assert.equal(profileFormat.readGatewayCorporateProfileFile(path.join(rehearsalRoot, "absent.json")).status, "absent");
  guard.assertNoViolations();
  console.log(`gateway install smoke: rehearsal record pi_sha=${piSha} pi_version=${piVersion} contract_version=${descriptorValue.contractVersion}`);
  console.log("gateway install smoke: PASS");
} finally {
  // The isolated-test runner removes the sandbox after exit.
}
