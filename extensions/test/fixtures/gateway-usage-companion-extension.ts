import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function gatewayUsageCompanionExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (typeof ctx.ui.setStatus === "function") ctx.ui.setStatus("companion-status", "OTHER-EXT-STATUS");
  });
}
