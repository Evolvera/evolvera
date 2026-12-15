import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export class GatewayVaultUnavailableError extends Error {
  constructor() {
    super("Native Gateway credential storage is unavailable.");
    this.name = "GatewayVaultUnavailableError";
  }
}

export interface GatewayVault {
  read(service: string, account: string): Promise<string | undefined>;
  write(service: string, account: string, value: string): Promise<void>;
  remove(service: string, account: string): Promise<void>;
}

interface VaultResponse {
  value: string | null;
  error: string | null;
}

export class NativeGatewayVault implements GatewayVault {
  private readonly helperPath = fileURLToPath(new URL("./vault.swift", import.meta.url));

  constructor(private readonly keychainPath?: string) {}

  async read(service: string, account: string): Promise<string | undefined> {
    const result = await this.invoke({ action: "get", service, account });
    return result.value ?? undefined;
  }

  async write(service: string, account: string, value: string): Promise<void> {
    await this.invoke({ action: "set", service, account, value });
  }

  async remove(service: string, account: string): Promise<void> {
    await this.invoke({ action: "delete", service, account });
  }

  private async invoke(input: {
    action: "get" | "set" | "delete";
    service: string;
    account: string;
    value?: string;
  }): Promise<VaultResponse> {
    if (process.platform !== "darwin") throw new GatewayVaultUnavailableError();
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "DEVELOPER_DIR", "SDKROOT"]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]));
    const child = spawnSync("swift", [this.helperPath], {
      input: JSON.stringify({ ...input, keychainPath: this.keychainPath ?? null }),
      encoding: "utf8",
      env,
      maxBuffer: 16 * 1024,
      timeout: 20_000,
    });
    if (child.error?.code === "ENOENT" || child.error?.code === "ETIMEDOUT") throw new GatewayVaultUnavailableError();
    let response: VaultResponse;
    try {
      response = JSON.parse(child.stdout) as VaultResponse;
    } catch {
      throw new Error("Native Gateway credential storage returned an invalid response.");
    }
    if (response.error === "keychain_unavailable" || input.action === "get" && response.error === "keychain_read_failed") {
      throw new GatewayVaultUnavailableError();
    }
    if (child.error || child.status !== 0 || response.error) throw new Error("Native Gateway credential storage failed.");
    return response;
  }
}
