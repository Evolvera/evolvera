import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayClient, GatewayError } from "./client.js";
import { createGatewaySimulator } from "./simulator.js";
import { GATEWAY_COMMAND, GATEWAY_ENV_URL, SYNTHETIC_PROFILE } from "./contract.js";

interface SessionState {
  controller: AbortController;
}

interface CommandContext {
  ui: {
    input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

function sessionClient(ctx: CommandContext, signal: AbortSignal): GatewayClient {
  const baseUrl = process.env[GATEWAY_ENV_URL];
  if (!baseUrl) throw new GatewayError("Disconnected. Set PI_GATEWAY_URL to an HTTPS origin to enable Gateway requests.", { code: "configuration" });
  return new GatewayClient({
    baseUrl,
    credentials: {
      async resolve() {
        return await ctx.ui.input("Gateway device credential", "Enter device credential", { signal });
      },
    },
  });
}

function reportError(ctx: CommandContext, error: unknown): void {
  const message = error instanceof GatewayError ? `${error.message} [${error.code}]` : "Gateway request failed.";
  ctx.ui.notify(message, "error");
}

function helpText(): string {
  return [
    "/gateway — disconnected until PI_GATEWAY_URL is configured.",
    "/gateway status — show local connection configuration without network access.",
    "/gateway profile — read the authenticated device profile.",
    "/gateway test — read the bundled synthetic profile fixture without network access.",
  ].join("\n");
}

export default function gatewayExtension(pi: ExtensionAPI): void {
  let session: SessionState | undefined;

  pi.on("session_start", () => {
    session?.controller.abort();
    session = { controller: new AbortController() };
  });

  pi.on("session_shutdown", () => {
    session?.controller.abort();
    session = undefined;
  });

  pi.registerCommand(GATEWAY_COMMAND, {
    description: "Connect PI to the configured Gateway",
    getHelp: helpText,
    handler: async (args, rawContext) => {
      const ctx = rawContext as unknown as CommandContext;
      const state = session ?? { controller: new AbortController() };
      session = state;
      const [command] = args.trim().split(/\s+/, 1);
      if (!command || command === "help") {
        ctx.ui.notify(helpText(), "info");
        return;
      }
      if (command === "status") {
        const baseUrl = process.env[GATEWAY_ENV_URL];
        if (!baseUrl) {
          ctx.ui.notify("Disconnected. No Gateway endpoint is configured; no network request was made.", "info");
          return;
        }
        try {
          sessionClient(ctx, state.controller.signal);
          ctx.ui.notify("Gateway endpoint is configured; no network request was made.", "info");
        } catch (error) {
          reportError(ctx, error);
        }
        return;
      }
      if (command === "test") {
        try {
          const simulator = createGatewaySimulator();
          const client = new GatewayClient({
            baseUrl: "https://gateway.synthetic.invalid",
            credentials: { async resolve() { return "synthetic-device-credential"; } },
            fetchImpl: simulator.fetch,
          });
          await client.readProfile(state.controller.signal);
          ctx.ui.notify(`Synthetic profile read: ${String(SYNTHETIC_PROFILE.profile.display_name)} (${SYNTHETIC_PROFILE.fixture}); no network request was made.`, "info");
        } catch (error) {
          reportError(ctx, error);
        }
        return;
      }
      if (command === "profile") {
        try {
          const client = sessionClient(ctx, state.controller.signal);
          await client.readProfile(state.controller.signal);
          ctx.ui.notify("Authenticated profile read completed.", "info");
        } catch (error) {
          reportError(ctx, error);
        }
        return;
      }
      ctx.ui.notify(`Unknown /gateway command: ${command}. Use /gateway help.`, "warning");
    },
  });
}
