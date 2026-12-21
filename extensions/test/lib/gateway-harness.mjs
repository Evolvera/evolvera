import { spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

export function createTestCertificate(sandbox) {
  const certPath = path.join(sandbox, "gateway-origin-certificate.pem");
  const keyPath = path.join(sandbox, "gateway-origin-key.pem");
  const result = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`Failed to create the synthetic HTTPS certificate: ${result.stderr}`);
  return { certPath, keyPath, cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
}

export async function startSimulatorOrigin(simulator, certificate, options = {}) {
  const requests = [];
  let intercept;
  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, async (request, response) => {
    response.once("error", () => undefined);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const record = {
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization ?? null,
      ifNoneMatch: request.headers["if-none-match"] ?? null,
      body: Buffer.concat(chunks).toString("utf8"),
      status: 0,
    };
    requests.push(record);
    try {
      const injected = intercept ? await intercept(record) : undefined;
      if (injected) {
        if (injected.destroy) {
          record.status = 0;
          response.destroy();
          return;
        }
        record.status = injected.status;
        response.writeHead(injected.status, injected.headers);
        response.end(injected.body);
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined) continue;
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const bodyAllowed = !["GET", "HEAD"].includes(request.method ?? "GET");
      const syntheticResponse = await simulator.fetch(`https://gateway.synthetic.invalid${request.url}`, {
        method: request.method,
        headers,
        body: bodyAllowed ? Buffer.concat(chunks) : undefined,
      });
      const responseHeaders = {};
      syntheticResponse.headers.forEach((value, name) => { responseHeaders[name] = value; });
      record.status = syntheticResponse.status;
      response.writeHead(syntheticResponse.status, responseHeaders);
      response.flushHeaders?.();
      if (!syntheticResponse.body) {
        response.end();
        return;
      }
      const reader = syntheticResponse.body.getReader();
      let closed = false;
      response.once("close", () => {
        closed = true;
        reader.cancel().catch(() => undefined);
      });
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (closed) break;
          if (value && value.byteLength) {
            if (!response.write(Buffer.from(value))) {
              await new Promise((resolve) => {
                const settle = () => resolve(undefined);
                response.once("drain", settle);
                response.once("close", settle);
              });
            }
          }
        }
        if (!closed) response.end();
      } catch (error) {
        if (!closed) response.destroy(error instanceof Error ? error : new Error("Synthetic stream failed."));
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      record.status = 500;
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "simulator_error", message: error instanceof Error ? error.message : "Simulator failed." } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `https://127.0.0.1:${server.address().port}`;
  return {
    origin,
    requests,
    setIntercept(handler) { intercept = handler; },
    clearIntercept() { intercept = undefined; },
    async close() {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function markGatewaySettingsSnapshot(sandbox) {
  const files = ["settings.json", "auth.json", "models.json", "trust.json"];
  const snapshot = new Map();
  for (const name of files) {
    const file = path.join(sandbox, "agent", name);
    snapshot.set(name, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);
  }
  return snapshot;
}

export function assertGatewaySettingsUnchanged(sandbox, snapshot) {
  for (const [name, expected] of snapshot) {
    const file = path.join(sandbox, "agent", name);
    const actual = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    if (actual !== expected) throw new Error(`PI configuration file changed during Gateway flow: ${name}`);
  }
}

export function readVaultStore(file) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function listFiles(root) {
  if (!fs.existsSync(root)) return [];
  const results = [];
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile()) results.push(fullPath);
    }
  }
  return results.sort();
}

export function seedSyntheticSession(sandbox, sessionId, text = "Synthetic old conversation message.") {
  const projectDir = path.join(sandbox, "agent", "sessions", `--${sandbox.replace(/^\/+/, "").replace(/[/\\:]/g, "-")}--`);
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox },
    {
      type: "message",
      id: "00000001",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: text, timestamp: 1_767_225_601_000 },
    },
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}
