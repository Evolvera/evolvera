import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHILD_MARKER = "PI_TEST_ISOLATION_CHILD";
const SANDBOX_VARIABLE = "PI_TEST_SANDBOX";
const BASE_ENV_KEYS = new Set([
  "PATH", "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "TMPDIR", "PI_CODING_AGENT_DIR", "LANG", "TERM", CHILD_MARKER, SANDBOX_VARIABLE,
  // Set by the `sh -c` that raises loopback inside the new network namespace.
  "PWD", "SHLVL", "_",
]);

function createSandbox() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-isolated-"));
  for (const directory of ["home", "config", "cache", "data", "state", "agent", "tmp"]) {
    fs.mkdirSync(path.join(sandbox, directory), { recursive: true, mode: 0o700 });
  }
  return sandbox;
}

export function cleanEnvironment(sandbox, extra = {}) {
  return {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: path.join(sandbox, "home"),
    XDG_CONFIG_HOME: path.join(sandbox, "config"),
    XDG_CACHE_HOME: path.join(sandbox, "cache"),
    XDG_DATA_HOME: path.join(sandbox, "data"),
    XDG_STATE_HOME: path.join(sandbox, "state"),
    TMPDIR: path.join(sandbox, "tmp"),
    PI_CODING_AGENT_DIR: path.join(sandbox, "agent"),
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    ...extra,
  };
}

export function sandboxRoot() {
  const root = process.env[SANDBOX_VARIABLE];
  if (!root) throw new Error("The test is not running inside its isolated sandbox.");
  return root;
}

export async function assertNetworkIsolated() {
  const attempt = (host, port) => new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("timeout");
    }, 1_500);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve(error.code ?? "error");
    });
  });
  for (const [host, port] of [["192.0.2.1", 443], ["203.0.113.1", 443]]) {
    const outcome = await attempt(host, port);
    if (outcome === "connected" || outcome === "timeout") {
      throw new Error(`Network isolation check failed: ${host}:${port} -> ${outcome}`);
    }
  }
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const loopback = await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: server.address().port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  await new Promise((resolve) => server.close(resolve));
  if (!loopback) throw new Error("Loopback is unavailable inside the isolated test network namespace.");
}

export function assertCleanEnvironment() {
  const root = sandboxRoot();
  for (const [key, value] of Object.entries(process.env)) {
    if (!BASE_ENV_KEYS.has(key)) {
      throw new Error(`Unexpected inherited environment variable in isolated test: ${key}`);
    }
    if (key === "HOME" && !value?.startsWith(root)) throw new Error("HOME is not confined to the test sandbox.");
    if (key === "PI_CODING_AGENT_DIR" && !value?.startsWith(root)) throw new Error("PI_CODING_AGENT_DIR is not confined to the test sandbox.");
    if (key === "PWD" && !value?.startsWith(root)) throw new Error("PWD is not confined to the test sandbox.");
  }
  if (process.env.HOME !== path.join(root, "home")) throw new Error("HOME is not the synthetic sandbox home.");
  if (process.env.PI_CODING_AGENT_DIR !== path.join(root, "agent")) throw new Error("PI_CODING_AGENT_DIR is not the synthetic sandbox agent directory.");
}

export function networkGuardEnvironment(sandbox, extra = {}) {
  const guardPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "loopback-guard.cjs");
  const violationsPath = path.join(sandbox, "network-violations.jsonl");
  return {
    env: {
      ...extra,
      NODE_OPTIONS: `--require ${guardPath}`,
      PI_TEST_NET_VIOLATIONS: violationsPath,
    },
    violationsPath,
    assertNoViolations() {
      if (!fs.existsSync(violationsPath)) {
        throw new Error("The loopback network guard was not loaded by the child process.");
      }
      const records = fs.readFileSync(violationsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (!records.some((record) => record.armed === true)) {
        throw new Error("The loopback network guard did not report readiness.");
      }
      const violations = records.filter((record) => record.violation);
      if (violations.length) {
        throw new Error(`Outbound connection outside loopback was attempted: ${violations.map((entry) => entry.violation).join(", ")}`);
      }
    },
  };
}

export async function establishIsolation(importMetaUrl) {
  if (process.env[CHILD_MARKER] === "1") {
    assertCleanEnvironment();
    await assertNetworkIsolated();
    return;
  }
  const available = process.platform === "linux"
    && spawnSync("unshare", ["-rn", "true"], { stdio: "ignore" }).status === 0;
  if (!available) {
    throw new Error("Isolated smoke tests require a Linux network namespace (unshare -rn); refusing to run with external network available.");
  }
  const sandbox = createSandbox();
  const unshareBinary = spawnSync("sh", ["-c", "command -v unshare"], { encoding: "utf8" }).stdout.trim() || "unshare";
  const env = cleanEnvironment(sandbox, { [CHILD_MARKER]: "1", [SANDBOX_VARIABLE]: sandbox });
  const scriptPath = fileURLToPath(importMetaUrl);
  const child = spawn(unshareBinary, ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", process.execPath, scriptPath, ...process.argv.slice(2)], {
    stdio: "inherit",
    env,
    cwd: sandbox,
    detached: true,
  });
  const forward = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The child already exited.
    }
  };
  const onTerm = () => {
    forward("SIGTERM");
    const force = setTimeout(() => {
      forward("SIGKILL");
      fs.rmSync(sandbox, { recursive: true, force: true });
      process.exit(1);
    }, 2_000);
    force.unref();
  };
  process.once("SIGTERM", onTerm);
  process.once("SIGINT", onTerm);
  const outcome = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  forward("SIGTERM");
  fs.rmSync(sandbox, { recursive: true, force: true });
  if (outcome.error) throw outcome.error;
  if (outcome.signal) process.exit(1);
  process.exit(outcome.code ?? 1);
}
