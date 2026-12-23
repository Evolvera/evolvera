import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { realpath } from "node:fs/promises";
import { matchesKey, Key } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_JSON_LINE_BYTES = 2 * 1024 * 1024;
const INITIALIZATION_DEADLINE_MS = 20_000;
const SESSION_DEADLINE_MS = 20_000;
const PROMPT_DEADLINE_MS = 5 * 60_000;
const CLOSE_DEADLINE_MS = 2_000;
const REAP_GRACE_MS = 500;
export type AgyFailureKind =
	| "authentication"
	| "protocol"
	| "permission"
	| "budget"
	| "deadline"
	| "cancelled"
	| "process"
	| "quota"
	| "upstream";

export class AgyError extends Error {
	readonly kind: AgyFailureKind;
	readonly status?: number;
	readonly code?: string | number;

	constructor(kind: AgyFailureKind, message: string, details?: { status?: number; code?: string | number }) {
		super(message);
		this.name = kind === "quota" ? "RateLimitError" : "AgyError";
		this.kind = kind;
		this.status = details?.status;
		this.code = details?.code;
	}
}

interface RpcResponse {
	jsonrpc: string;
	id?: string | number;
	method?: string;
	params?: any;
	result?: any;
	error?: { code?: string | number; message?: string; data?: any };
}



function makeError(kind: AgyFailureKind, message: string, details?: { status?: number; code?: string | number }): AgyError {
	return new AgyError(kind, message, details);
}

function isObject(value: unknown): value is Record<string, any> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quotaProof(error: RpcResponse["error"]): boolean {
	if (!error) return false;
	const data = isObject(error.data) ? error.data : {};
	return [error.code, data.reason, data.code].some(value => /^(QUOTA_EXCEEDED|INSUFFICIENT_QUOTA|USAGE_LIMIT)$/i.test(String(value ?? "")));
}

function rpcError(error: NonNullable<RpcResponse["error"]>): AgyError {
	const message = "Check agy login and outbound network access";
	const data = isObject(error.data) ? error.data : {};
	const statusValue = data.statusCode ?? data.status ?? error.code;
	const status = typeof statusValue === "number" && statusValue >= 400 && statusValue <= 599 ? statusValue : undefined;
	const details = { status, code: error.code };
	if (quotaProof(error)) return makeError("quota", `AGY insufficient_quota: ${message}`, { ...details, status: status ?? 429 });
	if (status === 401 || error.code === -32000 || String(error.code ?? "").toLowerCase() === "auth_required") {
		return makeError("authentication", `AGY authentication required: ${message}`, details);
	}
	return makeError("upstream", `AGY ACP error (${status ?? (typeof error.code === "number" ? error.code : "unknown")}): ${message}`, details);
}

function cancelOutcome(optionId?: string): unknown {
	return optionId
		? { outcome: { outcome: "selected", optionId } }
		: { outcome: { outcome: "cancelled" } };
}


async function withSession(
	cwd: string, signal: AbortSignal,
	run: (sessionId: string, request: RequestACP) => Promise<void>,
	onUpdate: (update: any) => void,
	approve: (details: string, signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
	if (signal.aborted) throw makeError("cancelled", "AGY cancelled before startup");
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(?:PATH|HOME|USER|LOGNAME|TMPDIR|TEMP|TMP|LANG|LC_.+|XDG_.+|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|USERPROFILE|SSL_CERT_FILE|SSL_CERT_DIR|(?:HTTPS?|ALL|NO)_PROXY)$/i.test(key),
	));

	const child = spawn("agy", ["acp", "--process-per-session", "--sandbox"], {
		cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
	});
	const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
	let sessionId: string | undefined;
	let nextId = 0;
	let pending: { id: number; method: string; resolve: (value: any) => void; reject: (error: Error) => void } | undefined;
	let failure: Error | undefined;
	const dialogs = new AbortController();
	let permissionPending = false;
	function send(packet: object) {
		if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
	}
	function fail(error: Error) {
		if (failure) return;
		failure = error;
		dialogs.abort();
		if (sessionId) send({ method: "session/cancel", params: { sessionId } });
		pending?.reject(error);
	}
	const abort = () => fail(makeError("cancelled", "AGY request cancelled"));
	const disconnected = () => fail(makeError("process", "AGY ACP disconnected; check agy installation and login"));
	child.on("error", disconnected);
	child.stdin.on("error", disconnected);
	child.stdout.on("error", disconnected).on("end", disconnected);
	signal?.addEventListener("abort", abort, { once: true });
	const request: RequestACP = async (method, params, timeout) => {
		if (failure) throw failure;
		const id = ++nextId;
		const timer = setTimeout(() => fail(makeError("deadline", `AGY ${method} exceeded ${timeout} ms`)), timeout);
		try {
			return await new Promise((resolve, reject) => {
				pending = { id, method, resolve, reject };
				send({ id, method, params });
			});
		} finally {
			clearTimeout(timer);
			pending = undefined;
		}
	};
	function handle(message: RpcResponse) {
		if (message.jsonrpc !== "2.0") throw new Error();
		const { id, method, params } = message;
		if (method && id !== undefined) {
			if (method === "session/request_permission" && sessionId && params?.sessionId === sessionId && pending?.method === "session/prompt" && !permissionPending) {
				permissionPending = true;
				const options = Array.isArray(params.options) ? params.options : [];
				const allow = options.find((o: any) => o?.kind === "allow_once" && typeof o.optionId === "string");
				const reject = options.find((o: any) => o?.kind === "reject_once" && typeof o.optionId === "string");
				const tool = params.toolCall;
				const details = isObject(tool) ? JSON.stringify(tool, null, 2) : "";
				const decide = allow && typeof tool?.title === "string" && tool.title && details.length <= 2000
					? approve(safeText(details), dialogs.signal) : Promise.resolve(false);
				void decide.then(allowed => {
					if (failure || dialogs.signal.aborted) return;
					send({ id, result: cancelOutcome(allowed ? allow.optionId : reject?.optionId) });
				}, () => fail(makeError("permission", "AGY permission dialog failed")))
					.finally(() => { permissionPending = false; });
			} else {
				send({ id, error: { code: -32601, message: "Client method unavailable" } });
				fail(makeError("protocol", "Unsupported ACP client request"));
			}
		} else if (method === "session/update" && sessionId && params?.sessionId === sessionId) {
			if (pending?.method === "session/prompt") onUpdate(params.update);
		} else if (!method && pending && id === pending.id) {
			if (message.error) pending.reject(rpcError(message.error));
			else pending.resolve(message.result);
		}
	}
	let buffer = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		if (failure) return;
		try {
			const lines = (buffer + chunk).split("\n");
			buffer = lines.pop()!;
			if (Buffer.byteLength(buffer) > MAX_JSON_LINE_BYTES) throw new Error();
			for (const line of lines) {
				if (Buffer.byteLength(line) > MAX_JSON_LINE_BYTES) throw new Error();
				if (line.trim()) handle(JSON.parse(line));
				if (failure) break;
			}
		} catch (error) {
			fail(error instanceof AgyError ? error : makeError("protocol", "Invalid ACP frame"));
		}
	});
	try {
		const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pi-agy", version: "1" } }, INITIALIZATION_DEADLINE_MS);
		if (init?.protocolVersion !== 1) throw makeError("protocol", "Expected ACP protocol version 1");
		const session = await request("session/new", { cwd, mcpServers: [] }, SESSION_DEADLINE_MS);
		if (typeof session?.sessionId !== "string" || !session.sessionId) throw makeError("protocol", "Missing ACP sessionId");
		sessionId = session.sessionId;
		await run(sessionId, request);
		if (failure) throw failure;
		if (init.agentCapabilities?.sessionCapabilities?.close) await request("session/close", { sessionId }, CLOSE_DEADLINE_MS);
	} finally {
		dialogs.abort();
		signal.removeEventListener("abort", abort);
		child.stdin.end();
		const terminate = setTimeout(() => child.kill("SIGTERM"), REAP_GRACE_MS);
		const kill = setTimeout(() => child.kill("SIGKILL"), 2 * REAP_GRACE_MS);
		await closed;
		clearTimeout(terminate);
		clearTimeout(kill);
	}
}

type RequestACP = (method: string, params: object, timeout: number) => Promise<any>;

const RESULT_TYPE = "antigravity-result";

function safeText(text: string): string {
	return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "�");
}

export default function agyExtension(pi: ExtensionAPI): void {
	let active = false;
	pi.on("context", (event) => ({ messages: event.messages.filter(message =>
		!(message.role === "custom" && message.customType === RESULT_TYPE)) }));
	pi.registerCommand("antigravity", {
		description: "Delegate a task to the official Antigravity agent via ACP",
		async handler(args, ctx) {
			if (!ctx.hasUI || active || !ctx.isIdle()) return;
			active = true;
			const controller = new AbortController();
			let unsubscribe: (() => void) | undefined;
			let output = "";
			let outputBytes = 0;
			let tool = "";
			const diffs = new Map<string, string>();
			let diffBytes = 0;
			try {
				const task = args.trim() || (await ctx.ui.input("Tarefa para o Antigravity"))?.trim();
				if (!task) return;
				if (Buffer.byteLength(task) > MAX_OUTPUT_BYTES) throw makeError("budget", "Tarefa ACP excede 64 KiB");
				const cwd = await realpath(ctx.cwd);
				if (!await ctx.ui.confirm("Delegar ao Antigravity?", `Workspace: ${safeText(cwd)}\nO CLI oficial pode carregar hooks e configuração locais. Prossiga apenas em workspace confiável e com dados autorizados.`)) return;
				unsubscribe = ctx.ui.onTerminalInput(data => {
					if (!matchesKey(data, Key.escape)) return;
					controller.abort();
					return { consume: true };
				});
				const render = () => ctx.ui.setWidget(RESULT_TYPE, ["Antigravity · Esc cancela", ...(tool ? [tool] : []), ...output.slice(-800).split("\n").slice(-5)]);
				render();
				await withSession(cwd, controller.signal, async (sessionId, request) => {
					const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: task }] }, PROMPT_DEADLINE_MS);
					if (result?.stopReason !== "end_turn") throw makeError("upstream", "A tarefa ACP não terminou normalmente");
				}, update => {
					if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
						outputBytes += Buffer.byteLength(update.content.text);
						if (outputBytes > MAX_OUTPUT_BYTES) throw makeError("budget", "Resposta ACP excede 64 KiB");
						output += safeText(update.content.text);
					} else if (["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
						if (typeof update.title === "string") tool = safeText(update.title.replace(/\s+/g, " ").slice(0, 120));
						if (Array.isArray(update.content)) for (const diff of update.content) {
							if (diff?.type !== "diff" || typeof diff.path !== "string" || typeof diff.newText !== "string") continue;
							const detail = `Arquivo: ${safeText(diff.path)}\nAntes:\n${safeText(typeof diff.oldText === "string" ? diff.oldText : "(novo arquivo)")}\nDepois:\n${safeText(diff.newText)}`;
							diffBytes += Buffer.byteLength(detail);
							if (diffBytes > MAX_OUTPUT_BYTES) throw makeError("budget", "Alterações ACP excedem 64 KiB");
							diffs.set(diff.path, detail);
						}
					} else return;
					render();
				}, (details, signal) => ctx.ui.confirm("Autorizar uma vez no Antigravity?", details, { signal, timeout: 60_000 }));
			} catch (error) {
				ctx.ui.notify(error instanceof AgyError ? error.message : "Falha ao iniciar a sessão Antigravity", "warning");
			} finally {
				unsubscribe?.();
				ctx.ui.setWidget(RESULT_TYPE, undefined);
				active = false;
				const content = [output, ...diffs.values()].filter(Boolean).join("\n\n");
				if (content) pi.sendMessage({ customType: RESULT_TYPE, content, display: true }, { triggerTurn: false });
			}
		},
	});
}
