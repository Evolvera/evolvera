import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";

interface ChildMessage {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
}

function assistantText(message: ChildMessage | undefined): string {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

export default function gatewaySubagentSpawnExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "spawn_child",
    label: "Spawn Child",
    description: "Spawn an isolated child PI session for a prompt using a delegated Gateway profile.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Child prompt." }),
      model: Type.Optional(Type.String({ description: "Child model reference." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const agentDir = getAgentDir();
      const parentFile = ctx.sessionManager.getSessionFile?.();
      const sessionManager = parentFile
        ? SessionManager.create(ctx.cwd, join(agentDir, "sessions"), { parentSession: parentFile })
        : SessionManager.inMemory(ctx.cwd);
      const loader = new DefaultResourceLoader({
        cwd: ctx.cwd,
        agentDir,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await loader.reload();
      const reference = typeof params.model === "string" && params.model ? params.model : "fallback/luna";
      const separator = reference.indexOf("/");
      const provider = separator === -1 ? reference : reference.slice(0, separator);
      const modelId = separator === -1 ? reference : reference.slice(separator + 1);
      const model = ctx.modelRegistry.find(provider, modelId);
      if (!model) {
        return { isError: true, content: [{ type: "text", text: `Child model not found: ${reference}` }] };
      }
      const runtime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
      const { session } = await createAgentSession({
        cwd: ctx.cwd,
        agentDir,
        sessionManager,
        settingsManager: SettingsManager.create(ctx.cwd, agentDir),
        modelRegistry: ctx.modelRegistry,
        ...(runtime !== undefined ? { modelRuntime: runtime as never } : {}),
        model,
        tools: [],
        customTools: [],
        resourceLoader: loader as never,
      });
      await session.bindExtensions({});
      try {
        await session.prompt(params.prompt);
        const messages = Array.isArray(session.messages) ? (session.messages as ChildMessage[]) : [];
        const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
        const sessionId = session.sessionId;
        if (assistant?.stopReason === "error") {
          return {
            isError: true,
            content: [{ type: "text", text: `Child error: ${typeof assistant.errorMessage === "string" ? assistant.errorMessage : "unknown error"}` }],
            details: { sessionId },
          };
        }
        return { content: [{ type: "text", text: assistantText(assistant) || "(no child text)" }], details: { sessionId } };
      } finally {
        try {
          await session.extensionRunner?.emit?.({ type: "session_shutdown", reason: "quit" });
        } catch {
          // A failed lifecycle emit cannot leak the child session.
        }
        try {
          session.dispose();
        } catch {
          // Disposal is best-effort after the child has answered.
        }
      }
    },
  });
}
