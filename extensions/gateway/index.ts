import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GatewayClient, GatewayError } from "./client.js";
import { createGatewaySimulator } from "./simulator.js";
import { GATEWAY_COMMAND, GATEWAY_ENV_URL, SYNTHETIC_PROFILE } from "./contract.js";

interface SessionState {
  controller: AbortController;
  credential?: string;
  profile?: Record<string, unknown>;
  providers?: readonly { id: string; health: string; operations: readonly string[] }[];
}

interface CommandContext {
  ui: {
    input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

function sessionClient(state: SessionState): GatewayClient {
  const baseUrl = process.env[GATEWAY_ENV_URL];
  if (!baseUrl) throw new GatewayError("Disconnected. Set PI_GATEWAY_URL to an HTTPS origin to enable Gateway requests.", { code: "configuration" });
  return new GatewayClient({
    baseUrl,
    credentials: { async resolve() { return state.credential; } },
  });
}

function maskIdentity(profile: Record<string, unknown>): string {
  const value = [profile.email, profile.identity, profile.user, profile.subject]
    .find((candidate) => typeof candidate === "string" && candidate.length > 0);
  if (typeof value !== "string") return "identity verified";
  const separator = value.indexOf("@");
  if (separator > 1) return `${value[0]}***${value.slice(separator)}`;
  return `${value.slice(0, 1)}***${value.slice(-1)}`;
}

function reportError(ctx: CommandContext, error: unknown): void {
  const message = error instanceof GatewayError ? `${error.message} [${error.code}]` : "Gateway request failed.";
  ctx.ui.notify(message, "error");
}

function helpText(): string {
  return [
    "/gateway login — authenticate this PI session with a device credential.",
    "/gateway logout — disconnect this PI session without revoking the device.",
    "/gateway status — read the authenticated profile and provider catalog.",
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
      if (command === "login") {
        const baseUrl = process.env[GATEWAY_ENV_URL];
        if (!baseUrl) {
          ctx.ui.notify("Set PI_GATEWAY_URL to an HTTPS origin before logging in.", "error");
          return;
        }
        try {
          const candidate = await ctx.ui.input("Gateway device credential", "Enter device credential", { signal: state.controller.signal });
          if (!candidate) return;
          const client = new GatewayClient({ baseUrl, credentials: { async resolve() { return candidate; } } });
          const result = await client.readProfile(state.controller.signal);
          if (!result.value) throw new GatewayError("Gateway did not return an authenticated profile.", { code: "invalid_contract" });
          if (state.credential && !await ctx.ui.confirm("Switch Gateway profile?", `Switch from ${maskIdentity(state.profile ?? {})} to ${maskIdentity(result.value)} at ${new URL(baseUrl).origin}?`)) return;
          state.credential = candidate;
          state.profile = result.value;
          state.providers = undefined;
          ctx.ui.notify(`Connected to ${new URL(baseUrl).origin} as ${maskIdentity(result.value)}.`, "info");
        } catch (error) {
          reportError(ctx, error);
        }
        return;
      }
      if (command === "logout") {
        delete state.credential;
        delete state.profile;
        delete state.providers;
        ctx.ui.notify("Gateway disconnected from this PI session; the device credential was not revoked.", "info");
        return;
      }
      if (command === "status") {
        try {
          const client = sessionClient(state);
          const profile = await client.readProfile(state.controller.signal);
          const providers = await client.listProviders(state.controller.signal);
          state.profile = profile.value;
          state.providers = providers.value;
          ctx.ui.notify(`Connected as ${maskIdentity(profile.value)}; ${providers.value.length} provider(s) available.`, "info");
        } catch (error) {
          if (error instanceof GatewayError && error.code === "unauthorized") {
            delete state.credential;
            delete state.profile;
            delete state.providers;
          }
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
          const client = sessionClient(state);
          const result = await client.readProfile(state.controller.signal);
          state.profile = result.value;
          ctx.ui.notify("Authenticated profile read completed.", "info");
        } catch (error) {
          if (error instanceof GatewayError && error.code === "unauthorized") {
            delete state.credential;
            delete state.profile;
            delete state.providers;
          }
          reportError(ctx, error);
        }
        return;
      }
      ctx.ui.notify(`Unknown /gateway command: ${command}. Use /gateway help.`, "warning");
    },
  });
}
