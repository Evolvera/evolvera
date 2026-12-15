import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const piCliPath = path.join(resolvePiSdkRoot(import.meta.url), "dist/bundle/cli.js");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-tui-smoke-"));
const agentDir = path.join(sandbox, "agent");
const rpcHome = path.join(sandbox, "rpc-home");
const rpcAgentDir = path.join(sandbox, "rpc-agent");
const certPath = path.join(sandbox, "certificate.pem");
const keyPath = path.join(sandbox, "private-key.pem");
const tokenPath = path.join(sandbox, "synthetic-device-key");
const outputPath = path.join(sandbox, "terminal.log");
const token = "synthetic-device-token-tui";
let server;
let child;
let childOutput = "";
let requests = [];

try {
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  const certificate = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8", stdio: "ignore" });
  assert.equal(certificate.status, 0);
  server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/me" && request.method === "GET") {
      response.end(JSON.stringify({ issuer: "synthetic-issuer", identity: "tui-user@example.invalid", organization: "synthetic-organization", device: "synthetic-device" }));
    } else {
      response.writeHead(404);
      response.end(JSON.stringify({ error: { code: "not_found", message: "Synthetic endpoint not found." } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `https://127.0.0.1:${server.address().port}`;
  const expectScript = [
    "set timeout 35",
    "log_user 1",
    `log_file -noappend ${outputPath}`,
    `spawn -noecho env HOME=${sandbox} PI_CODING_AGENT_DIR=${agentDir} PI_GATEWAY_URL=${origin} OPENAI_BASE_URL=${origin} OPENAI_API_KEY=synthetic-provider-key NODE_EXTRA_CA_CERTS=${certPath} PI_OFFLINE=1 ${process.execPath} ${piCliPath} --offline --model openai/gpt-4o-mini --no-mcp --no-tools --no-skills --no-context-files --no-prompt-templates --extension ${path.join(repoRoot, "extensions/gateway/index.ts")}`,
    "expect \"Press ctrl+o to show full startup help.\"",
    "expect \"gateway\"",
    "after 1000",
    "send -- \"/gateway login --ephemeral\\r\"",
    "expect \"Gateway device credential\"",
    `set token_file [open ${tokenPath} r]`,
    "set token [read $token_file]",
    "close $token_file",
    "send -- \"$token\\r\"",
    "expect \"Use an ephemeral Gateway session?\"",
    "send -- \"\\r\"",
    "expect \"Connected to https://127.0.0.1\"",
    "send -- \"\\004\"",
    "expect eof",
    "log_file",
  ].join("\n");
  child = spawn("expect", ["-c", expectScript], { cwd: sandbox, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TERM: "xterm-256color" } });
  child.stdout.on("data", (chunk) => { childOutput += chunk.toString(); });
  child.stderr.on("data", (chunk) => { childOutput += chunk.toString(); });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
      const redact = (value) => value.replaceAll(token, "[redacted]");
      reject(new Error(`PI TUI login exceeded the bounded smoke-test deadline. Expect output: ${redact(childOutput.slice(-4000))} TUI output: ${redact(output.slice(-4000))}`));
    }, 45_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  const terminalOutput = fs.readFileSync(outputPath, "utf8");
  assert.equal(result.code, 0, terminalOutput.replaceAll(token, "[redacted]").slice(-2000));
  assert.equal(terminalOutput.includes("v1.5.0"), true);
  assert.equal(terminalOutput.includes(token), false);
  assert.deepEqual(requests.map(({ url }) => url), ["/v1/me"]);
  assert.equal(requests[0].authorization, `Bearer ${token}`);
  const sessionFiles = path.join(agentDir, "sessions");
  if (fs.existsSync(sessionFiles)) {
    const files = fs.readdirSync(sessionFiles, { recursive: true }).filter((entry) => typeof entry === "string");
    for (const file of files) {
      const fullPath = path.join(sessionFiles, file);
      if (fs.statSync(fullPath).isFile()) assert.equal(fs.readFileSync(fullPath, "utf8").includes(token), false);
    }
  }

  fs.mkdirSync(rpcHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(rpcAgentDir, { recursive: true, mode: 0o700 });
  const rpcChild = spawn(process.execPath, [piCliPath, "--mode", "rpc", "--offline", "--no-mcp", "--no-tools", "--no-skills", "--no-context-files", "--no-prompt-templates", "--extension", path.join(repoRoot, "extensions/gateway/index.ts")], {
    cwd: sandbox,
    env: { ...process.env, HOME: rpcHome, PI_CODING_AGENT_DIR: rpcAgentDir, PI_GATEWAY_URL: origin, PI_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  child = rpcChild;
  const rpcLines = createInterface({ input: rpcChild.stdout });
  let rpcOutput = "";
  const nextRpcRecord = (predicate, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PI RPC did not produce the expected startup or command record. Output: ${rpcOutput.slice(-3000)}`)), timeoutMs);
    const onLine = (line) => {
      rpcOutput += `${line}\n`;
      let record;
      try { record = JSON.parse(line); } catch { return; }
      if (!predicate(record)) return;
      clearTimeout(timer);
      rpcLines.off("line", onLine);
      resolve(record);
    };
    rpcLines.on("line", onLine);
  });
  const stateResponse = nextRpcRecord((record) => record.type === "response" && record.id === "gateway-state");
  rpcChild.stdin.write(`${JSON.stringify({ id: "gateway-state", type: "get_state" })}\n`);
  await stateResponse;
  const rpcResponse = nextRpcRecord((record) => record.type === "response" && record.id === "gateway-login-no-ui");
  rpcChild.stdin.write(`${JSON.stringify({ id: "gateway-login-no-ui", type: "prompt", message: "/gateway login" })}\n`);
  const response = await rpcResponse;
  assert.equal(response.success, true);
  assert.equal(response.data.disposition, "handled");
  assert.equal(requests.length, 1);
  assert.equal(rpcOutput.includes(token), false);
  rpcChild.kill("SIGTERM");
  await new Promise((resolve) => rpcChild.once("exit", resolve));
  child = undefined;
  console.log("gateway TUI/RPC smoke: PASS");
} finally {
  if (child && child.exitCode === null) child.kill("SIGTERM");
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(sandbox, { recursive: true, force: true });
}
