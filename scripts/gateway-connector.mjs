import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(scriptDir, "..");

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const parsed = { command: argv[0], repo: defaultRepo, agentDir: undefined, setOrigin: undefined, clear: false, validateOnly: false };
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
  if (parsed.clear) {
    if (!parsed.validateOnly) modules.profileFormat.removeGatewayCorporateProfileFile(profileFile);
    process.stdout.write("Corporate Gateway profile cleared.\n");
    return;
  }
  let origin;
  try {
    origin = modules.origin.parseGatewayOrigin(parsed.setOrigin, { allowLoopback: false }).origin;
  } catch (error) {
    fail(error instanceof Error && error.message ? error.message : "Invalid corporate Gateway destination.");
  }
  try {
    const allowed = modules.origin.parseAllowedGatewayOrigins(process.env[modules.origin.GATEWAY_ALLOWED_ORIGINS_ENV], { allowLoopback: false });
    if (allowed && !allowed.has(origin)) {
      fail(`Gateway origin ${origin} is not listed in ${modules.origin.GATEWAY_ALLOWED_ORIGINS_ENV}.`);
    }
  } catch (error) {
    fail(error instanceof Error && error.message ? error.message : "Invalid allowed-origin configuration.");
  }
  if (!parsed.validateOnly) {
    modules.profileFormat.writeGatewayCorporateProfileFile(profileFile, origin);
    process.stdout.write(`Corporate Gateway profile set for ${origin}.\n`);
  }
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
