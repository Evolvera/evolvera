import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function probe(dir: string, name: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const script = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ tokenPresent: Boolean(process.env.PI_GATEWAY_DELEGATION) }))";
    spawnSync(process.execPath, ["-e", script, path.join(dir, name)], { env: process.env, stdio: "ignore" });
  } catch {
    // The environment probe is best-effort test evidence.
  }
}

export default function envProbeExtension(pi: ExtensionAPI): void {
  const dir = process.env.PI_GATEWAY_TEST_ENV_PROBE_DIR;
  if (!dir) return;
  probe(dir, `early-factory-${process.pid}.json`);
  pi.on("session_start", (_event, ctx) => {
    probe(dir, `early-session-${ctx.sessionManager.getSessionId()}-${process.pid}.json`);
  });
}
