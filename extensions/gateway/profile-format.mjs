import fs from "node:fs";
import path from "node:path";

export const GATEWAY_CORPORATE_PROFILE_VERSION = 1;
export const GATEWAY_CORPORATE_PROFILE_FILE = "corporate-profile.json";
export const GATEWAY_CORPORATE_PROFILE_MAX_BYTES = 4096;

function invalid(reason) {
  return { status: "invalid", reason };
}

export function gatewayCorporateProfilePath(agentDir) {
  return path.join(agentDir, "gateway", GATEWAY_CORPORATE_PROFILE_FILE);
}

export function parseGatewayCorporateProfileText(text) {
  if (typeof text !== "string") return invalid("profile content is not text");
  if (Buffer.byteLength(text, "utf8") > GATEWAY_CORPORATE_PROFILE_MAX_BYTES) return invalid("profile exceeds the size limit");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid("profile is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalid("profile must be a JSON object");
  for (const key of Object.keys(parsed)) {
    if (key !== "version" && key !== "origin") return invalid("profile contains unknown fields");
  }
  if (parsed.version !== GATEWAY_CORPORATE_PROFILE_VERSION) return invalid("profile version is not supported");
  if (typeof parsed.origin !== "string" || parsed.origin.length === 0 || parsed.origin.length > 512) return invalid("profile origin is missing or invalid");
  return { status: "valid", origin: parsed.origin };
}

export function readGatewayCorporateProfileFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return invalid("profile could not be inspected");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return invalid("profile must be a regular file");
  if (stat.size > GATEWAY_CORPORATE_PROFILE_MAX_BYTES) return invalid("profile exceeds the size limit");
  let text;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(GATEWAY_CORPORATE_PROFILE_MAX_BYTES + 1);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes > GATEWAY_CORPORATE_PROFILE_MAX_BYTES) return invalid("profile exceeds the size limit");
      text = buffer.subarray(0, bytes).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return invalid("profile could not be read");
  }
  return parseGatewayCorporateProfileText(text);
}

export function serializeGatewayCorporateProfile(origin) {
  return `${JSON.stringify({ version: GATEWAY_CORPORATE_PROFILE_VERSION, origin }, null, 2)}\n`;
}

export function writeGatewayCorporateProfileFile(file, origin) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, serializeGatewayCorporateProfile(origin), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The temporary file is already gone.
    }
    throw error;
  }
}

export function removeGatewayCorporateProfileFile(file) {
  try {
    fs.rmSync(file, { force: false });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}
