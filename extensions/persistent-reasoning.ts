import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Persistent reasoning is a GPT-6.3 Astra mode in the OpenAI Responses API; it is a request shape,
// not a thinking level, and the API rejects a request that sets both.
// https://developers.openai.com/api/docs/guides/persistent-reasoning

export const SETTINGS_KEY = "persistentReasoning";
export const PROVIDER_ID = "openai";
export const MODEL_ID = "gpt-6.3-astra";
export const DEADLINE = "24h";
export const ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";
export const DEADLINE_EXCEEDED_REASON = "reasoning_deadline_exceeded";
const STATUS_KEY = "persistent-reasoning";
const CANCEL_TIMEOUT_MS = 10_000;

export interface ModelIdentity {
  provider?: unknown;
  id?: unknown;
}

export function isPersistentEligible(model: ModelIdentity | undefined): boolean {
  return model?.provider === PROVIDER_ID && model?.id === MODEL_ID;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const persistentBlock = () => ({ experimental: { persistent: { deadline: DEADLINE } } });

// A configuration_update item sets effort for the rest of the conversation; renewing the deadline
// through the same item is the documented way to extend it.
// https://developers.openai.com/api/docs/guides/persistent-reasoning#renew-a-deadline-before-the-model-finishes
function rewriteConfigurationUpdate(item: Json): Json {
  const reasoning = isRecord(item.reasoning) ? { ...item.reasoning } : {};
  delete reasoning.effort;
  return { ...item, reasoning: { ...reasoning, ...persistentBlock() } };
}

export function applyPersistentReasoning(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const request: Json = { ...payload };
  const reasoning = isRecord(request.reasoning) ? { ...request.reasoning } : {};
  delete reasoning.effort;
  request.reasoning = { ...reasoning, ...persistentBlock() };
  request.background = true;
  const tools = Array.isArray(request.tools) ? [...request.tools] : [];
  if (!tools.some((tool) => isRecord(tool) && tool.type === "clock")) tools.push({ type: "clock" });
  request.tools = tools;
  const include = Array.isArray(request.include) ? [...request.include] : [];
  if (!include.includes(ENCRYPTED_REASONING_INCLUDE)) include.push(ENCRYPTED_REASONING_INCLUDE);
  request.include = include;
  if (Array.isArray(request.input)) {
    request.input = request.input.map((item) => (isRecord(item) && item.type === "configuration_update" ? rewriteConfigurationUpdate(item) : item));
  }
  return request;
}

export function deadlineExceededMessage(errorMessage: string, deadline: string): string {
  return errorMessage.includes(DEADLINE_EXCEEDED_REASON)
    ? `Persistent reasoning expirou (${DEADLINE_EXCEEDED_REASON}): o turno passou do deadline de ${deadline} antes do modelo começar o próximo passo. O trabalho feito até aqui está preservado; envie a próxima mensagem para abrir um novo turno de ${deadline}.`
    : errorMessage;
}

export function readPersistentReasoning(settingsPath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    return parsed?.[SETTINGS_KEY] === true;
  } catch {
    return false;
  }
}

export function writePersistentReasoning(settingsPath: string, enabled: boolean): void {
  let settings: Json = {};
  const entry = lstatSync(settingsPath, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("Settings must be a regular file.");
  if (existsSync(settingsPath)) {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
    if (!isRecord(parsed)) throw new Error("Settings file is invalid or unavailable.");
    settings = parsed;
  }
  settings[SETTINGS_KEY] = enabled;
  const directory = dirname(settingsPath);
  mkdirSync(directory, { recursive: true });
  const fileMode = statSync(settingsPath, { throwIfNoEntry: false })?.mode ?? 0o600;
  const scratch = mkdtempSync(join(directory, ".persistent-reasoning-"));
  try {
    const temporary = join(scratch, "settings.json");
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: fileMode & 0o777, flag: "wx" });
    renameSync(temporary, settingsPath);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const settingCache = new Map<string, { mtimeMs: number; enabled: boolean }>();

export function persistentEnabled(settingsPath: string): boolean {
  try {
    const stat = statSync(settingsPath);
    const cached = settingCache.get(settingsPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.enabled;
    const enabled = readPersistentReasoning(settingsPath);
    settingCache.set(settingsPath, { mtimeMs: stat.mtimeMs, enabled });
    return enabled;
  } catch {
    return false;
  }
}

export interface CancelTarget {
  baseUrl: string;
  responseId: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

// A background response keeps running and billing after the client disconnects.
// https://developers.openai.com/api/docs/guides/background#cancel-a-background-response
export async function cancelBackgroundResponse(
  target: CancelTarget,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = CANCEL_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  const base = target.baseUrl.replace(/\/+$/, "");
  const request = fetchImpl(`${base}/responses/${encodeURIComponent(target.responseId)}/cancel`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      ...target.headers,
    },
    signal: controller.signal,
  }).then((response) => response.ok);
  // The abort signal alone is not enough: a fetch implementation that ignores it would leave the
  // cancellation pending forever, so the deadline races the request itself.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([request, deadline]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export default function persistentReasoningExtension(pi: ExtensionAPI): void {
  const settingsPath = join(getAgentDir(), "settings.json");
  let inFlight: { sessionId: string; responseId: string } | undefined;

  const updateStatus = (ctx: { ui: { setStatus(key: string, text: string | undefined): void } }, model: ModelIdentity | undefined) => {
    ctx.ui.setStatus(STATUS_KEY, persistentEnabled(settingsPath) && isPersistentEligible(model) ? "🧠24h" : undefined);
  };

  const idleTimeoutHint = (): string => {
    const settings = readJson(join(getAgentDir(), "settings.json"));
    const idle = isRecord(settings) ? settings.httpIdleTimeoutMs : undefined;
    if (idle === "disabled" || idle === 0) return "";
    return " Turnos longos podem passar do timeout ocioso de HTTP: defina httpIdleTimeoutMs como \"disabled\" nas settings se o turno ficar minutos sem eventos.";
  };

  pi.on("session_start", (_event, ctx) => updateStatus(ctx, ctx.model));

  pi.on("model_select", (event, ctx) => updateStatus(ctx, event.model));

  pi.on("before_provider_request", (event, ctx) => {
    if (!persistentEnabled(settingsPath) || !isPersistentEligible(ctx.model)) return undefined;
    return applyPersistentReasoning(event.payload);
  });

  pi.on("provider_stream_event", (event, ctx) => {
    const data = event.data as { type?: unknown; response?: { id?: unknown } } | undefined;
    if (data?.type !== "response.created" || typeof data.response?.id !== "string") return;
    inFlight = { sessionId: ctx.sessionManager.getSessionId(), responseId: data.response.id };
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
    if (message.role !== "assistant") return undefined;
    if (typeof message.errorMessage === "string" && message.errorMessage.includes(DEADLINE_EXCEEDED_REASON)) {
      inFlight = undefined;
      return { message: { ...event.message, errorMessage: deadlineExceededMessage(message.errorMessage, DEADLINE) } };
    }
    if (!inFlight || inFlight.sessionId !== ctx.sessionManager.getSessionId()) return undefined;
    if (message.stopReason !== "aborted" && message.stopReason !== "error") {
      inFlight = undefined;
      return undefined;
    }
    const { responseId } = inFlight;
    inFlight = undefined;
    const model = ctx.model;
    if (!model) return undefined;
    void (async () => {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return;
      await cancelBackgroundResponse({ baseUrl: auth.baseUrl ?? model.baseUrl, responseId, apiKey: auth.apiKey, headers: auth.headers });
    })();
    return undefined;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    inFlight = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.registerCommand("persist", {
    description: "Toggle GPT-6.3 Astra persistent reasoning (24h deadline): /persist on | off | status",
    handler: async (rawArgs, ctx) => {
      const action = rawArgs.trim().toLowerCase();
      if (action === "" || action === "status") {
        if (!persistentEnabled(settingsPath)) {
          ctx.ui.notify("Persistent reasoning desligado: as requisições usam o reasoning effort fixo do nível de thinking.", "info");
          return;
        }
        ctx.ui.notify(
          isPersistentEligible(ctx.model)
            ? `Persistent reasoning ativo: o GPT-6.3 Astra recebe deadline=24h, a tool clock e background, e o effort fixo deixa de ser enviado.${idleTimeoutHint()}`
            : "Persistent reasoning ativo, mas o modelo atual não é o GPT-6.3 Astra: só ele aceita o modo, então estas requisições seguem com effort fixo.",
          "info",
        );
        return;
      }
      if (action !== "on" && action !== "off") {
        ctx.ui.notify("Uso: /persist on | off | status", "warning");
        return;
      }
      try {
        writePersistentReasoning(settingsPath, action === "on");
      } catch {
        ctx.ui.notify("Não foi possível salvar a preferência em settings.json; o modo não foi alterado.", "warning");
        return;
      }
      updateStatus(ctx, ctx.model);
      ctx.ui.notify(
        action === "on"
          ? `Persistent reasoning ativado para o GPT-6.3 Astra: deadline=24h, tool clock, background, sem effort fixo. Latência e custo acompanham o tempo que o modelo realmente usar.${idleTimeoutHint()}`
          : "Persistent reasoning desativado: as requisições voltaram ao reasoning effort fixo do nível de thinking.",
        action === "on" ? "warning" : "info",
      );
    },
  });
}