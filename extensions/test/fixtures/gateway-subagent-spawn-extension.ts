import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { GATEWAY_DELEGATION_ENV, requestGatewayDelegationToken } from "../../gateway/delegation.js";

interface ChildMessage {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  provider?: unknown;
  model?: unknown;
}

function assistantText(message: ChildMessage | undefined): string {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

interface ChildProcessHandle {
  child: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  records: Record<string, unknown>[];
  pending: Map<string, { resolve: (value: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }>;
  sequence: number;
  settledWaiters: (() => void)[];
  request(payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitSettled(timeoutMs?: number): Promise<void>;
}

export default function gatewaySubagentSpawnExtension(pi: ExtensionAPI): void {
  const childProcesses = new Map<string, ChildProcessHandle>();
  const independentProcesses = new Map<string, { child: ChildProcess; stdoutFile: string; stderrFile: string; stdinFile: string }>();
  const issuedTokens = new Set<string>();

  function independentDir(): string {
    return process.env.PI_GATEWAY_TEST_CHILD_LOG_DIR ?? process.cwd();
  }

  function recordList(stdoutText: string): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    for (const line of stdoutText.split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Partial lines while the child is writing are ignored.
      }
    }
    return records;
  }

  function independentStatus(sessionId: string): Record<string, unknown> {
    const entry = independentProcesses.get(sessionId);
    const pidFile = join(independentDir(), `child-${sessionId}.pid`);
    const stdoutFile = entry?.stdoutFile ?? join(independentDir(), `child-${sessionId}.stdout`);
    const stderrFile = entry?.stderrFile ?? join(independentDir(), `child-${sessionId}.stderr`);
    const stdout = existsSync(stdoutFile) ? readFileSync(stdoutFile, "utf8") : "";
    const records = recordList(stdout);
    const messages = records
      .filter((record) => record.type === "message_end" && (record.message as { role?: unknown } | undefined)?.role === "assistant")
      .map((record) => record.message as ChildMessage)
      .map((message) => ({
        provider: message.provider, model: message.model, stopReason: message.stopReason,
        errorMessage: typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 400) : undefined,
        text: assistantText(message),
      }));
    const settled = records.filter((record) => record.type === "agent_settled").length;
    const pid = entry?.child.pid ?? (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) || null : null);
    return {
      sessionId, pid, exited: entry ? entry.child.exitCode !== null : null, settled, messages,
      stdout: stdout.slice(-32_000), stderr: existsSync(stderrFile) ? readFileSync(stderrFile, "utf8").slice(-32_000) : "",
    };
  }

  function childExecutable(): string | undefined {
    const configured = process.env.PI_GATEWAY_TEST_PI_CLI;
    if (configured && existsSync(configured)) return configured;
    const argvPath = process.argv[1];
    return argvPath && existsSync(argvPath) && argvPath.endsWith("cli.js") ? argvPath : undefined;
  }

  function startChildProcess(sessionId: string, prompt: string, cwd: string): ChildProcessHandle | string {
    const cli = childExecutable();
    if (!cli) return "child PI CLI is unavailable for the test spawn";
    if (childProcesses.has(sessionId)) return `child process already running: ${sessionId}`;
    return sessionId;
  }

  function spawnIndependentChild(sessionId: string, cli: string, prompt: string, cwd: string, token: string, followUpPrompt?: string, extraEnv?: Record<string, string>): string | undefined {
    const dir = independentDir();
    mkdirSync(dir, { recursive: true });
    const stdinFifo = join(dir, `child-${sessionId}.stdin.fifo`);
    if (!existsSync(stdinFifo)) return "independent child requires a stdin fifo held open by the caller";
    const stdinFile = stdinFifo;
    const stdoutFile = join(dir, `child-${sessionId}.stdout`);
    const stderrFile = join(dir, `child-${sessionId}.stderr`);
    const pidFile = join(dir, `child-${sessionId}.pid`);
    const fdIn = openSync(stdinFile, "r", 0o600);
    const fdOut = openSync(stdoutFile, "w", 0o600);
    const fdErr = openSync(stderrFile, "w", 0o600);
    const env = { ...process.env, ...(extraEnv ?? {}), [GATEWAY_DELEGATION_ENV]: token };
    delete env.PI_GATEWAY_URL;
    try {
      const child = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-tools", "--session-id", sessionId], {
        cwd, env, detached: true, stdio: [fdIn, fdOut, fdErr],
      });
      child.unref();
      if (child.pid) writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
      independentProcesses.set(sessionId, { child, stdoutFile, stderrFile, stdinFile });
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : "independent child spawn failed";
    } finally {
      closeSync(fdIn);
      closeSync(fdOut);
      closeSync(fdErr);
    }
  }

  function childLogPath(sessionId: string): string | undefined {
    const dir = process.env.PI_GATEWAY_TEST_CHILD_LOG_DIR;
    if (!dir) return undefined;
    return join(dir, `child-${sessionId}.json`);
  }

  function snapshot(status: Record<string, unknown>): void {
    const dir = process.env.PI_GATEWAY_TEST_CHILD_LOG_DIR;
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      const file = childLogPath(String(status.sessionId));
      if (file) writeFileSync(file, JSON.stringify(status), { mode: 0o600 });
    } catch {
      // Child evidence capture is best effort.
    }
  }

  function statusOf(sessionId: string, handle: ChildProcessHandle | undefined): Record<string, unknown> {
    if (!handle) return { sessionId, missing: true };
    const messages = handle.records
      .filter((record) => record.type === "message_end" && (record.message as { role?: unknown } | undefined)?.role === "assistant")
      .map((record) => record.message as ChildMessage)
      .map((message) => ({
        provider: message.provider, model: message.model, stopReason: message.stopReason,
        errorMessage: typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 400) : undefined,
        text: assistantText(message),
      }));
    const settled = handle.records.filter((record) => record.type === "agent_settled").length;
    return {
      sessionId, pid: handle.child.pid ?? null, exited: handle.child.exitCode !== null, settled, messages,
      stdout: handle.stdout.slice(-32_000), stderr: handle.stderr.slice(-32_000),
    };
  }

  function createHandle(
    sessionId: string,
    cli: string,
    prompt: string,
    cwd: string,
    token: string,
    followUpPrompt?: string,
    extraEnv?: Record<string, string>,
    followUpDelayMs?: number,
  ): ChildProcessHandle | string {
    const env = { ...process.env, ...(extraEnv ?? {}), [GATEWAY_DELEGATION_ENV]: token };
    delete env.PI_GATEWAY_URL;
    const child = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-tools", "--session-id", sessionId], {
      cwd, env, stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map<string, { resolve: (value: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }>();
    let settleWaiters: (() => void)[] = [];
    const handle: ChildProcessHandle = {
      child, stdout: "", stderr: "", records: [], pending, sequence: 0, settledWaiters: settleWaiters,
      waitSettled(timeoutMs = 20_000) {
        const existing = handle.records.filter((record) => record.type === "agent_settled").length;
        if (existing > 0) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          settleWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
      },
      request(payload, timeoutMs = 25_000) {
        const id = payload.id ?? `child-request-${++handle.sequence}`;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`child process ${payload.type} timed out`));
          }, timeoutMs);
          pending.set(id, { resolve, timer });
          child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
        });
      },
    };
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      handle.stdout += chunk;
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        let record: Record<string, unknown>;
        try { record = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        handle.records.push(record);
        if (record.type === "agent_settled") {
          for (const waiter of settleWaiters.splice(0)) waiter();
        }
        snapshot(statusOf(sessionId, handle));
        if (record.type === "response" && typeof record.id === "string" && pending.has(record.id)) {
          const entry = pending.get(record.id)!;
          clearTimeout(entry.timer);
          pending.delete(record.id);
          entry.resolve(record);
        }
      }
    });
    child.stderr.on("data", (chunk: string) => { handle.stderr += chunk; snapshot(statusOf(sessionId, handle)); });
    child.once("exit", () => {
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      for (const waiter of settleWaiters.splice(0)) waiter();
      snapshot(statusOf(sessionId, handle));
    });
    childProcesses.set(sessionId, handle);
    void (async () => {
      try {
        await handle.request({ type: "set_model", provider: "fallback", modelId: "luna" });
        await handle.request({ type: "prompt", message: prompt });
        if (followUpPrompt) {
          await handle.waitSettled();
          if (followUpDelayMs && followUpDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, followUpDelayMs));
          await handle.request({ type: "prompt", message: followUpPrompt });
        }
      } catch {
        // The status tool reports the failure through the captured records.
      }
    })();
    return handle;
  }

  function handleFor(sessionId: string): ChildProcessHandle | undefined {
    return childProcesses.get(sessionId);
  }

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

  pi.registerTool({
    name: "spawn_child_process",
    label: "Spawn Child Process",
    description: "Spawn a separate child PI process holding a delegation grant for the parent session.",
    parameters: Type.Object({
      sessionId: Type.String({ description: "Child process session id." }),
      prompt: Type.String({ description: "Child prompt." }),
      followUpPrompt: Type.Optional(Type.String({ description: "Prompt sent after the first child run settles." })),
      followUpDelayMs: Type.Optional(Type.Number({ description: "Delay before the follow-up prompt." })),
      extraEnv: Type.Optional(Type.Record(Type.String(), Type.String())),
      independent: Type.Optional(Type.Boolean({ description: "Detach the child with file-backed stdio so a parent crash does not end its input." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cli = childExecutable();
      if (!cli) return { isError: true, content: [{ type: "text", text: startChildProcess(params.sessionId, params.prompt, ctx.cwd) as string }] };
      if (childProcesses.has(params.sessionId)) return { isError: true, content: [{ type: "text", text: `child process already running: ${params.sessionId}` }] };
      const issued = await requestGatewayDelegationToken(ctx.sessionManager.getSessionId());
      if (!issued) return { isError: true, content: [{ type: "text", text: "delegation is unavailable for this session" }] };
      issuedTokens.add(issued.token);
      if (params.independent === true) {
        const failure = spawnIndependentChild(
          params.sessionId, cli, params.prompt, ctx.cwd, issued.token,
          typeof params.followUpPrompt === "string" ? params.followUpPrompt : undefined,
          params.extraEnv && typeof params.extraEnv === "object" ? params.extraEnv : undefined,
        );
        if (failure) return { isError: true, content: [{ type: "text", text: failure }] };
        return { content: [{ type: "text", text: `child process started for ${params.sessionId}` }], details: { sessionId: params.sessionId } };
      }
      const started = createHandle(
        params.sessionId,
        cli,
        params.prompt,
        ctx.cwd,
        issued.token,
        typeof params.followUpPrompt === "string" ? params.followUpPrompt : undefined,
        params.extraEnv && typeof params.extraEnv === "object" ? params.extraEnv : undefined,
        typeof params.followUpDelayMs === "number" && Number.isFinite(params.followUpDelayMs) ? params.followUpDelayMs : undefined,
      );
      if (typeof started === "string") return { isError: true, content: [{ type: "text", text: started }] };
      return { content: [{ type: "text", text: `child process started for ${params.sessionId}` }], details: { sessionId: params.sessionId } };
    },
  });

  pi.registerTool({
    name: "child_process_prompt",
    label: "Child Process Prompt",
    description: "Send one prompt to a running child PI process.",
    parameters: Type.Object({
      sessionId: Type.String({ description: "Child process session id." }),
      message: Type.String({ description: "Prompt message." }),
    }),
    async execute(_toolCallId, params) {
      const handle = handleFor(params.sessionId);
      if (!handle) return { isError: true, content: [{ type: "text", text: `unknown child process: ${params.sessionId}` }] };
      try {
        await handle.request({ type: "prompt", message: params.message }, 10_000);
        return { content: [{ type: "text", text: `prompt sent to ${params.sessionId}` }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "child prompt failed" }] };
      }
    },
  });

  pi.registerTool({
    name: "child_process_status",
    label: "Child Process Status",
    description: "Read the captured child process session outcome without secrets.",
    parameters: Type.Object({
      sessionId: Type.String({ description: "Child process session id." }),
    }),
    async execute(_toolCallId, params) {
      const handle = handleFor(params.sessionId);
      if (handle) return { content: [{ type: "text", text: JSON.stringify(statusOf(params.sessionId, handle)) }] };
      if (independentProcesses.has(params.sessionId) || existsSync(join(independentDir(), `child-${params.sessionId}.stdout`))) {
        return { content: [{ type: "text", text: JSON.stringify(independentStatus(params.sessionId)) }] };
      }
      return { isError: true, content: [{ type: "text", text: `unknown child process: ${params.sessionId}` }] };
    },
  });

  pi.registerTool({
    name: "stop_child_process",
    label: "Stop Child Process",
    description: "Stop a child PI process started by this extension.",
    parameters: Type.Object({
      sessionId: Type.String({ description: "Child process session id." }),
    }),
    async execute(_toolCallId, params) {
      const handle = handleFor(params.sessionId);
      if (!handle) return { content: [{ type: "text", text: `no child process: ${params.sessionId}` }] };
      handle.child.kill("SIGTERM");
      const timer = setTimeout(() => { try { handle.child.kill("SIGKILL"); } catch { /* already gone */ } }, 1_000);
      timer.unref?.();
      childProcesses.delete(params.sessionId);
      return { content: [{ type: "text", text: `stopped ${params.sessionId}` }] };
    },
  });

  pi.registerTool({
    name: "delegation_token_probe",
    label: "Delegation Token Probe",
    description: "Report whether any issued delegation token appears among candidate hex strings per artifact.",
    parameters: Type.Object({
      hex64ByArtifact: Type.Record(Type.String(), Type.Array(Type.String())),
    }),
    async execute(_toolCallId, params) {
      const matches: Record<string, boolean> = {};
      for (const [name, candidates] of Object.entries(params.hex64ByArtifact ?? {})) {
        matches[name] = Array.isArray(candidates) && candidates.some((candidate) => issuedTokens.has(candidate));
      }
      return { content: [{ type: "text", text: JSON.stringify({ matches }) }] };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    const dir = process.env.PI_GATEWAY_TEST_ENV_PROBE_DIR;
    if (!dir) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const timer = setTimeout(() => {
      try {
        mkdirSync(dir, { recursive: true });
        const probeScript = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ tokenPresent: Boolean(process.env.PI_GATEWAY_DELEGATION) }))";
        const probe = spawn(process.execPath, ["-e", probeScript, join(dir, `envprobe-${sessionId}.json`)], { env: process.env, stdio: "ignore" });
        probe.once("error", () => undefined);
      } catch {
        // The environment probe is best-effort test evidence.
      }
    }, 1000);
    timer.unref?.();
  });

  pi.on("session_shutdown", () => {
    for (const handle of childProcesses.values()) {
      try { handle.child.kill("SIGTERM"); } catch { /* already gone */ }
    }
    childProcesses.clear();
  });
}
