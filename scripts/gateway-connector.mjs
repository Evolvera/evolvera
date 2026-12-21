import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(scriptDir, "..");
const SESSION_ENV_KEYS = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_REPORT_RUN",
  "PI_GATEWAY_DELEGATION",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_ACCOUNT_LAUNCH_CONTEXT",
];

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const parsed = {
    command: argv[0], repo: defaultRepo, agentDir: undefined, piPackage: undefined,
    setOrigin: undefined, clear: false, validateOnly: false, preflightOnly: false,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--repo":
        parsed.repo = path.resolve(argv[++index] ?? "");
        break;
      case "--agent-dir": {
        const value = argv[++index];
        if (!value) fail("--agent-dir requires a directory.");
        parsed.agentDir = path.resolve(value);
        break;
      }
      case "--pi-package": {
        const value = argv[++index];
        if (!value) fail("--pi-package requires a package directory.");
        parsed.piPackage = path.resolve(value);
        break;
      }
      case "--set": {
        const value = argv[++index];
        if (!value) fail("--set requires an HTTPS origin.");
        if (parsed.setOrigin !== undefined) fail("--set accepts a single origin.");
        parsed.setOrigin = value;
        break;
      }
      case "--clear":
        parsed.clear = true;
        break;
      case "--validate-only":
        parsed.validateOnly = true;
        break;
      case "--preflight-only":
        parsed.preflightOnly = true;
        break;
      default:
        fail(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

function requireAgentDir(parsed) {
  if (!parsed.agentDir) fail("--agent-dir is required.");
  return parsed.agentDir;
}

function parseSemver(value) {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return undefined;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  return parts.every((part) => Number.isSafeInteger(part) && part >= 0) ? parts : undefined;
}

function compareSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

async function loadGatewayModules(repo) {
  const gatewayDir = path.join(repo, "extensions", "gateway");
  const originPath = path.join(gatewayDir, "origin.ts");
  const contractPath = path.join(gatewayDir, "contract.ts");
  if (!fs.existsSync(originPath) || !fs.existsSync(contractPath)) {
    fail(`Gateway connector source is incomplete under ${gatewayDir}.`);
  }
  const origin = await import(pathToFileURL(originPath).href);
  const contract = await import(pathToFileURL(contractPath).href);
  const profileFormat = await import(pathToFileURL(path.join(gatewayDir, "profile-format.mjs")).href);
  return { gatewayDir, origin, contract, profileFormat };
}

function probePiHost(parsed, modules) {
  const dir = parsed.piPackage ?? process.env.PI_GATEWAY_HOST_PACKAGE;
  if (!dir) {
    return { capable: false, reason: "the PI host package directory was not provided (--pi-package), so the blocking hooks required for a corporate profile cannot be verified" };
  }
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
  } catch {
    return { capable: false, reason: `the PI host package at ${dir} could not be read to verify blocking hooks` };
  }
  const parsedVersion = parseSemver(version);
  const minimum = parseSemver(modules.contract.GATEWAY_HOST_MIN_VERSION);
  if (!parsedVersion || !minimum || compareSemver(parsedVersion, minimum) < 0 || parsedVersion[0] !== modules.contract.GATEWAY_HOST_MAX_MAJOR) {
    return { capable: false, reason: `PI host version ${version} is outside the verified compatible range (${modules.contract.GATEWAY_HOST_MIN_VERSION} or newer in the ${modules.contract.GATEWAY_HOST_MAX_MAJOR}.x series)` };
  }
  const candidates = [
    "dist/core/extensions/runner.js",
    "dist/core/extensions/types.d.ts",
    "dist/core/agent-session.js",
    "dist/bundle/cli.js",
  ];
  let text = "";
  let foundAny = false;
  for (const relative of candidates) {
    try {
      text += fs.readFileSync(path.join(dir, relative), "utf8");
      foundAny = true;
    } catch {
      // A different host layout may omit a candidate file; the hook markers below still prove capability.
    }
  }
  if (!foundAny || !text.includes("emitInput") || !text.includes("session_before_compact")) {
    return { capable: false, reason: `PI host version ${version} does not expose the input and compaction hooks required to enforce a corporate profile` };
  }
  return { capable: true, version };
}

const SHELL_EXECUTABLES = new Set(["bash", "sh", "zsh", "dash", "fish", "pwsh", "powershell", "cmd", "cmd.exe"]);

function commandLineIsPi(commandLine) {
  const args = commandLine.split("\0").filter((arg) => arg.length > 0);
  if (args.length === 0) return false;
  const executable = path.basename(args[0]).toLowerCase();
  if (SHELL_EXECUTABLES.has(executable)) return false;
  if (executable === "pi" || executable === "pi.js" || executable === "pi.cmd" || executable === "pi.exe" || executable === "pi-account-entry.mjs") return true;
  let script;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    script = arg;
    break;
  }
  if (!script) return false;
  const scriptBase = path.basename(script).toLowerCase();
  if (scriptBase === "pi" || scriptBase === "pi.js" || scriptBase === "pi-account-entry.mjs") return true;
  if (script.includes("pi-coding-agent") || script.includes("@earendil-works/pi-coding-agent")) return true;
  return false;
}

function parentProcessIsPi() {
  if (process.platform === "linux") {
    try {
      return commandLineIsPi(fs.readFileSync(`/proc/${process.ppid}/cmdline`, "utf8"));
    } catch {
      return false;
    }
  }
  if (process.platform === "win32") {
    try {
      const result = spawnSync("powershell", [
        "-NoProfile", "-Command",
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${process.ppid}"; if ($p -and $p.CommandLine) { $p.CommandLine }`,
      ], { encoding: "utf8", timeout: 3000 });
      const commandLine = (result.stdout ?? "").trim().replace(/ /g, "\0");
      return commandLine.length > 0 && commandLineIsPi(commandLine);
    } catch {
      return false;
    }
  }
  return false;
}

function detectPiSession(env = process.env) {
  for (const key of SESSION_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.trim().length > 0) return key;
  }
  return parentProcessIsPi() ? "parent process is PI" : undefined;
}

function refuseProfileChange(reason) {
  fail(`${reason} The corporate Gateway profile was not changed.`);
}

function readConfirmationLine() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    rl.once("line", (line) => { finish(line); try { rl.close(); } catch { /* closed */ } });
    rl.once("close", () => finish(""));
  });
}

async function requireOperatorAuthorization(action, phrase) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    refuseProfileChange(`Refusing to ${action} the corporate Gateway profile without an interactive terminal (stdin and stdout must be a TTY). Run this command directly in an operator terminal and type the requested confirmation phrase.`);
  }
  process.stdout.write(`To ${action} the corporate Gateway profile, type exactly:\n${phrase}\n> `);
  const answer = (await readConfirmationLine()).trim();
  if (answer !== phrase) {
    refuseProfileChange("Confirmation phrase did not match.");
  }
}

function restoreFile(file, content) {
  try {
    if (content === undefined) fs.rmSync(file, { force: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(file, 0o600);
    }
  } catch {
    // Restoring the previous content failed; the caller reports the original failure.
  }
}

function countFiles(root) {
  let count = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(absolute);
      else count += 1;
    }
  }
  return count;
}

function installConnector(parsed) {
  const agentDir = requireAgentDir(parsed);
  const source = path.join(parsed.repo, "extensions", "gateway");
  for (const required of ["index.ts", "contract.ts", "profile-format.mjs", "vault.swift"]) {
    if (!fs.existsSync(path.join(source, required))) fail(`Gateway connector source is missing ${required}.`);
  }
  const extensionsDir = path.join(agentDir, "extensions");
  const destination = path.join(extensionsDir, "gateway");
  for (const conflicting of ["gateway.ts", "gateway.js"]) {
    const conflictPath = path.join(extensionsDir, conflicting);
    if (fs.existsSync(conflictPath)) {
      fail(`A concurrent Gateway connector copy exists at ${conflictPath}. Remove that file and rerun the installer so PI discovers the connector once.`);
    }
  }
  fs.mkdirSync(extensionsDir, { recursive: true });
  const staging = path.join(extensionsDir, `.gateway-install-${process.pid}`);
  const backup = path.join(extensionsDir, `.gateway-previous-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.rmSync(backup, { recursive: true, force: true });
  try {
    fs.cpSync(source, staging, { recursive: true, dereference: false });
    if (fs.existsSync(destination)) fs.renameSync(destination, backup);
    try {
      fs.renameSync(staging, destination);
    } catch (error) {
      if (fs.existsSync(backup) && !fs.existsSync(destination)) fs.renameSync(backup, destination);
      throw error;
    }
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (fs.existsSync(backup) && !fs.existsSync(destination)) {
      try {
        fs.renameSync(backup, destination);
      } catch {
        // The previous connector tree remains under the backup path for manual recovery.
      }
    }
    throw error;
  }
  process.stdout.write(`Gateway connector installed at ${destination} (${countFiles(destination)} file(s)).\n`);
}

async function profileCommand(parsed) {
  const agentDir = requireAgentDir(parsed);
  if (parsed.clear && parsed.setOrigin !== undefined) fail("Use either --set <origin> or --clear, not both.");
  if (!parsed.clear && parsed.setOrigin === undefined) fail("Use --set <https origin> or --clear.");
  const modules = await loadGatewayModules(parsed.repo);
  const profileFile = modules.profileFormat.gatewayCorporateProfilePath(agentDir);
  const markerFile = modules.profileFormat.gatewayCorporateMarkerPath(agentDir);
  const sessionMarker = detectPiSession();
  if (sessionMarker) {
    refuseProfileChange(`Refusing to change the corporate Gateway profile from inside a PI session or agent subprocess (${sessionMarker}); run this command directly in an operator terminal.`);
  }
  const markerState = modules.profileFormat.readGatewayCorporateMarkerFile(markerFile);
  const profileState = modules.profileFormat.readGatewayCorporateProfileFile(profileFile);
  const configured = markerState.status !== "absent" || profileState.status !== "absent";
  const currentLabel = profileState.status === "valid"
    ? profileState.origin
    : profileState.status === "invalid" ? "invalid-profile" : markerState.status !== "absent" ? "missing-profile" : "unknown";

  if (parsed.clear) {
    if (!configured) {
      if (!parsed.validateOnly && !parsed.preflightOnly) process.stdout.write("No corporate Gateway profile is configured.\n");
      return;
    }
    if (parsed.preflightOnly) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        refuseProfileChange("Refusing to clear the corporate Gateway profile without an interactive terminal (stdin and stdout must be a TTY). Run this command directly in an operator terminal and type the requested confirmation phrase.");
      }
      return;
    }
    if (!parsed.validateOnly) {
      await requireOperatorAuthorization("clear", `CLEAR GATEWAY PROFILE ${currentLabel}`);
      const previousProfile = fs.existsSync(profileFile) ? fs.readFileSync(profileFile, "utf8") : undefined;
      const previousMarker = fs.existsSync(markerFile) ? fs.readFileSync(markerFile, "utf8") : undefined;
      try {
        modules.profileFormat.removeGatewayCorporateProfileFile(profileFile);
        modules.profileFormat.removeGatewayCorporateMarkerFile(markerFile);
      } catch (error) {
        restoreFile(profileFile, previousProfile);
        restoreFile(markerFile, previousMarker);
        fail(error instanceof Error && error.message ? error.message : String(error));
      }
      process.stdout.write("Corporate Gateway profile cleared.\n");
    }
    return;
  }

  let normalized;
  try {
    normalized = modules.origin.parseGatewayOrigin(parsed.setOrigin, { allowLoopback: false }).origin;
  } catch (error) {
    fail(error instanceof Error && error.message ? error.message : "Invalid corporate Gateway destination.");
  }
  try {
    const allowed = modules.origin.parseAllowedGatewayOrigins(process.env[modules.origin.GATEWAY_ALLOWED_ORIGINS_ENV], { allowLoopback: false });
    if (allowed && !allowed.has(normalized)) {
      fail(`Gateway origin ${normalized} is not listed in ${modules.origin.GATEWAY_ALLOWED_ORIGINS_ENV}.`);
    }
  } catch (error) {
    fail(error instanceof Error && error.message ? error.message : "Invalid allowed-origin configuration.");
  }
  if (parsed.validateOnly) return;
  if (parsed.preflightOnly) {
    const normalizedHash = modules.profileFormat.gatewayCorporateOriginHash(normalized);
    const sameDestination = configured
      && profileState.status === "valid"
      && profileState.origin === normalized
      && markerState.status === "valid"
      && markerState.originHash === normalizedHash;
    if (configured && !sameDestination && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      refuseProfileChange("Refusing to replace the corporate Gateway profile without an interactive terminal (stdin and stdout must be a TTY). Run this command directly in an operator terminal and type the requested confirmation phrase.");
    }
    return;
  }
  const host = probePiHost(parsed, modules);
  if (!host.capable) {
    fail(`Refusing to configure the corporate Gateway profile: ${host.reason}. Nothing was changed.`);
  }
  const normalizedHash = modules.profileFormat.gatewayCorporateOriginHash(normalized);
  const sameDestination = configured
    && profileState.status === "valid"
    && profileState.origin === normalized
    && markerState.status === "valid"
    && markerState.originHash === normalizedHash;
  if (configured && !sameDestination) {
    await requireOperatorAuthorization("replace", `REPLACE GATEWAY PROFILE ${currentLabel} WITH ${normalized}`);
  }
  const previousProfile = fs.existsSync(profileFile) ? fs.readFileSync(profileFile, "utf8") : undefined;
  const previousMarker = fs.existsSync(markerFile) ? fs.readFileSync(markerFile, "utf8") : undefined;
  try {
    modules.profileFormat.writeGatewayCorporateProfileFile(profileFile, normalized);
    modules.profileFormat.writeGatewayCorporateMarkerFile(markerFile, normalizedHash);
  } catch (error) {
    restoreFile(profileFile, previousProfile);
    restoreFile(markerFile, previousMarker);
    fail(error instanceof Error && error.message ? error.message : String(error));
  }
  process.stdout.write(`Corporate Gateway profile set for ${normalized}.\n`);
}

async function descriptor(parsed) {
  const modules = await loadGatewayModules(parsed.repo);
  process.stdout.write(`${JSON.stringify({
    contractVersion: modules.contract.GATEWAY_API_CONTRACT_VERSION,
    apiPrefix: modules.contract.GATEWAY_API_PREFIX,
    providerId: modules.contract.GATEWAY_PROVIDER_ID,
    verifiedHostVersions: modules.contract.GATEWAY_VERIFIED_HOST_VERSIONS,
    hostMinVersion: modules.contract.GATEWAY_HOST_MIN_VERSION,
  }, null, 2)}\n`);
}

const parsed = parseArgs(process.argv.slice(2));
try {
  if (parsed.command === "install") installConnector(parsed);
  else if (parsed.command === "profile") await profileCommand(parsed);
  else if (parsed.command === "descriptor") await descriptor(parsed);
  else fail("Usage: gateway-connector.mjs install|profile|descriptor [options]");
} catch (error) {
  fail(error instanceof Error && error.message ? error.message : String(error));
}
