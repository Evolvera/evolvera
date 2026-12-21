import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createGatewayExtension } from "../../gateway/index.js";
import { GatewayVaultUnavailableError, NativeGatewayVault, type GatewayVault } from "../../gateway/vault.js";

type Store = Record<string, Record<string, string>>;

function storePath(): string {
  const file = process.env.PI_GATEWAY_TEST_VAULT_FILE;
  if (!file) throw new Error("PI_GATEWAY_TEST_VAULT_FILE is required for the test vault.");
  return file;
}

function readStore(): Store {
  const file = storePath();
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as Store;
}

function writeStore(store: Store): void {
  const file = storePath();
  fs.writeFileSync(file, JSON.stringify(store), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function revokeAllDelegationGrants(): void {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configured ? configured : join(homedir(), ".pi", "agent");
  const dir = join(agentDir, "gateway", "delegations");
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      const grant = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (grant.revokedAt !== null && grant.revokedAt !== undefined) continue;
      fs.writeFileSync(file, `${JSON.stringify({ ...grant, revokedAt: Date.now() })}\n`, { mode: 0o600 });
    } catch {
      // The injected revocation is test-only evidence.
    }
  }
}

class TestFileVault implements GatewayVault {
  private fail(action: "read" | "write" | "remove"): void {
    const mode = process.env.PI_GATEWAY_TEST_VAULT_FAIL;
    if (mode === "unavailable" && action === "read") throw new GatewayVaultUnavailableError();
    if (mode === action) throw new Error(`Test vault ${action} failure.`);
  }

  async read(service: string, account: string): Promise<string | undefined> {
    this.fail("read");
    if (account.startsWith("credential:")) {
      const delay = Number(process.env.PI_GATEWAY_TEST_VAULT_CREDENTIAL_DELAY_MS);
      if (Number.isSafeInteger(delay) && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const marker = process.env.PI_GATEWAY_TEST_VAULT_INJECT_MARKER;
      if (marker && fs.existsSync(marker)) {
        try { fs.rmSync(marker, { force: true }); } catch { /* consumed once */ }
        revokeAllDelegationGrants();
      }
    }
    return readStore()[service]?.[account];
  }

  async write(service: string, account: string, value: string): Promise<void> {
    this.fail("write");
    const store = readStore();
    store[service] = { ...store[service], [account]: value };
    writeStore(store);
  }

  async remove(service: string, account: string): Promise<void> {
    this.fail("remove");
    const store = readStore();
    if (store[service]) {
      delete store[service][account];
      if (Object.keys(store[service]).length === 0) delete store[service];
    }
    writeStore(store);
  }
}

function ledgerRecorder(file: string | undefined): ((record: unknown) => void) | undefined {
  if (!file) return undefined;
  return (record) => {
    try {
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // Ledger recording is best-effort test evidence.
    }
  };
}

export default function gatewayTestVaultExtension(pi: ExtensionAPI): void {
  // Test-only override: the synthetic HTTPS simulator listens on loopback
  // 127.0.0.1. The production entry point never enables allowLoopback.
  const vault = process.env.PI_GATEWAY_TEST_VAULT_KIND === "native" ? new NativeGatewayVault() : new TestFileVault();
  const timeoutMs = Number(process.env.PI_GATEWAY_TEST_INFERENCE_TIMEOUT_MS);
  const inference = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : undefined;
  const recoveryPollMs = Number(process.env.PI_GATEWAY_TEST_RECOVERY_POLL_MS);
  const recoveryWaitMs = Number(process.env.PI_GATEWAY_TEST_RECOVERY_WAIT_MS);
  const recovery = {
    ...(Number.isSafeInteger(recoveryPollMs) && recoveryPollMs > 0 ? { pollIntervalMs: recoveryPollMs } : {}),
    ...(Number.isSafeInteger(recoveryWaitMs) && recoveryWaitMs > 0 ? { waitTimeoutMs: recoveryWaitMs } : {}),
  };
  const recoveryOption = Object.keys(recovery).length > 0 ? { recovery } : {};
  const unexpectedMarker = process.env.PI_GATEWAY_TEST_UNEXPECTED_MARKER;
  let fetchImpl: typeof fetch | undefined;
  if (unexpectedMarker) {
    const baseFetch = globalThis.fetch;
    fetchImpl = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes(unexpectedMarker)) {
        const response = await baseFetch(input, init);
        await response.body?.cancel().catch(() => undefined);
        return { get status() { throw new Error("synthetic unexpected failure: internal error overloaded rate limit 429 500 timeout connection refused fetch failed terminated"); } } as unknown as Response;
      }
      return baseFetch(input, init);
    };
  }
  const nowValue = Number(process.env.PI_GATEWAY_TEST_NOW);
  const now = Number.isFinite(nowValue) && nowValue > 0 ? () => nowValue : undefined;
  const hostVersion = process.env.PI_GATEWAY_TEST_HOST_VERSION?.trim();
  const extension = createGatewayExtension({
    vault,
    allowLoopback: true,
    ...(hostVersion ? { hostVersion } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(inference ? { inference } : {}),
    ...recoveryOption,
    ...(now ? { now } : {}),
  });
  const record = ledgerRecorder(process.env.PI_GATEWAY_TEST_LEDGER_FILE);
  if (record) extension.inferenceLedger.onChange(record);
  extension(pi);
}
