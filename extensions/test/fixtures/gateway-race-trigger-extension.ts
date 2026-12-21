import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function gatewayRaceTriggerExtension(pi: ExtensionAPI): void {
  pi.registerCommand("gateway-race-status", {
    description: "Test-only background gateway status trigger",
    handler: () => {
      void pi.sendUserMessage("/gateway status", { expandPromptTemplates: true });
    },
  });
  pi.registerCommand("gateway-race-usage", {
    description: "Test-only background gateway usage trigger",
    handler: () => {
      void pi.sendUserMessage("/gateway usage", { expandPromptTemplates: true });
    },
  });
}
