import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
	type Api, type AssistantMessage, type AssistantMessageEventStream, type Model,
	type SimpleStreamOptions, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "agy";
const API = "agy-acp";

const MODEL_IDS = [
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-argon",
	"gemini-4-carbon",
	"gemini-pro-orchestrator",
	"gemini-pro-orchestrator-neon",
	"gemini-pro-orchestrator-argon",
	"claude-sonnet-5-5",
	"claude-opus-5-5",
] as const;
const DENY_RULES = [
	"read_file(*)",
	"write_file(*)",
	"command(*)",
	"read_url(*)",
	"execute_url(*)",
	"download_url(*)",
	"mcp(*)",
] as const;
const SETTINGS = JSON.stringify({
	useG1Credits: false,
	toolPermission: "strict",
	allowNonWorkspaceAccess: false,
	permissions: { deny: DENY_RULES },
});
const AGENT_NAME = "pi-tool-bridge";
const AGENT_PROFILE = `---
name: ${AGENT_NAME}
description: Uses only the tool interface provided by Pi.
mainAgent: true
subagent: false
tools: []
commandExecutionPolicy: "off"
mcpServers: []
---
Follow the agy-brief for the assignment and how to request a Pi tool. Never call Antigravity tools.
`;
const MAX_CONTEXT_BYTES = 1_048_576;
const OUTPUT_RESERVE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = OUTPUT_RESERVE_BYTES;
const MAX_JSON_LINE_BYTES = 2 * 1024 * 1024;
const INITIALIZATION_DEADLINE_MS = 20_000;
const SESSION_DEADLINE_MS = 20_000;
const PROMPT_DEADLINE_MS = 5 * 60_000;
const CLOSE_DEADLINE_MS = 2_000;
const REAP_GRACE_MS = 500;
const TOOL_CALL_OPEN = "<pi-tool-call>";
const TOOL_CALL_CLOSE = "</pi-tool-call>";

export type AgyFailureKind =
	| "authentication"
	| "configuration"
	| "protocol"
	| "permission"
	| "internal-tool"
	| "invalid-tool-request"
	| "budget"
	| "deadline"
	| "cancelled"
	| "refusal"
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

type AgyResult = ReturnType<typeof outputResult>;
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


// One outstanding request at a time. Never expose CLI stderr or raw RPC errors.
async function withSession<T>(signal: AbortSignal | undefined, run: (session: any, request: RequestACP, images: boolean) => Promise<T>, onText?: (delta: string) => void): Promise<T> {
	if (signal?.aborted) throw makeError("cancelled", "AGY cancelled before startup");
	const cwd = await mkdtemp(join(tmpdir(), "pi-agy-"));
	try {
		await installAgentProfile(cwd);
		if (signal?.aborted) throw makeError("cancelled", "AGY cancelled before startup");
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
			/^(?:PATH|HOME|USER|LOGNAME|TMPDIR|TEMP|TMP|LANG|LC_.+|XDG_.+|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|USERPROFILE|SSL_CERT_FILE|SSL_CERT_DIR|(?:HTTPS?|ALL|NO)_PROXY)$/i.test(key),
		));

		const child = spawn("agy", ["--settings", SETTINGS, "acp", "--include-default-customizations=false", "--agent", AGENT_NAME], {
			cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
		});
		const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
		let sessionId: string | undefined;
		let nextId = 0;
		let pending: { id: number; method: string; resolve: (value: any) => void; reject: (error: Error) => void } | undefined;
		let failure: Error | undefined;
		function send(packet: object) {
			if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
		}
		function fail(error: Error) {
			if (failure) return;
			failure = error;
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
				if (method === "session/request_permission") {
					const reject = params?.options?.find((o: any) => o?.kind === "reject_once");
					send({ id, result: cancelOutcome(typeof reject?.optionId === "string" ? reject.optionId : undefined) });
					fail(makeError("permission", "AGY permission request denied"));
				} else {
					send({ id, error: { code: -32601, message: "Client method unavailable" } });
					fail(makeError("protocol", "Unsupported ACP client request"));
				}
			} else if (method === "session/update" && sessionId && params?.sessionId === sessionId) {
				const update = params.update;
				if (["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
					fail(makeError("internal-tool", "Native AGY tools are disabled"));
				} else if (pending?.method === "session/prompt" && update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
					if (typeof update.content.text !== "string") throw new Error();
					onText?.(update.content.text);
				}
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
			const result = await run(session, request, init.agentCapabilities?.promptCapabilities?.image === true);
			if (failure) throw failure;
			if (init.agentCapabilities?.sessionCapabilities?.close) await request("session/close", { sessionId }, CLOSE_DEADLINE_MS);
			return result;
		} finally {
			signal?.removeEventListener("abort", abort);
			child.stdin.end();
			const terminate = setTimeout(() => child.kill("SIGTERM"), REAP_GRACE_MS);
			const kill = setTimeout(() => child.kill("SIGKILL"), 2 * REAP_GRACE_MS);
			await closed;
			clearTimeout(terminate);
			clearTimeout(kill);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

type RequestACP = (method: string, params: object, timeout: number) => Promise<any>;
async function installAgentProfile(cwd: string): Promise<void> {
	const directory = join(cwd, ".agents", "agents");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await writeFile(join(directory, `${AGENT_NAME}.md`), AGENT_PROFILE, { mode: 0o600 });
}

function configOptions(result: any): any[] {
	if (!Array.isArray(result?.configOptions)) throw makeError("configuration", "AGY session/new did not provide ACP configOptions");
	return result.configOptions;
}

function optionValues(option: any): string[] {
	if (!option || option.type !== "select" || !Array.isArray(option.options)) return [];
	const values: string[] = [];
	for (const entry of option.options) {
		if (typeof entry?.value === "string") values.push(entry.value);
		else if (Array.isArray(entry?.options)) {
			for (const grouped of entry.options) if (typeof grouped?.value === "string") values.push(grouped.value);
		}
	}
	return values;
}

function modelOption(options: any[]): any {
	return options.find(option => option?.category === "model") ?? options.find(option => option?.id === "model");
}

function effortOption(options: any[]): any {
	return options.find(option => option?.category === "thought_level") ?? options.find(option => option?.id === "thought_level");
}

function validBase64(data: string): boolean {
	if (!data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return false;
	const unpadded = data.replace(/=+$/, "");
	if (unpadded.length % 4 === 1 || (data.includes("=") && data.length % 4 !== 0)) return false;
	return Buffer.from(data, "base64").toString("base64").replace(/=+$/, "") === unpadded;
}

interface PromptProjection {
	prompt: Array<Record<string, unknown>>;
	toolCatalog: Array<{ name: string; description: string; parameters: unknown }>;
}

function messageBlocks(message: Record<string, unknown>, role: string, attachments: Array<Record<string, unknown>>) {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	if (!Array.isArray(message.content)) {
		if (typeof message.summary === "string") return [{ type: "text", text: message.summary }];
		throw makeError("protocol", `Cannot preserve ${role} history: message content is not a supported block list`);
	}
	const blocks: Array<Record<string, unknown>> = [];
	for (const [index, block] of message.content.entries()) {
		if (!isObject(block)) throw makeError("protocol", `Cannot preserve ${role} history block ${index}`);
		if (block.type === "thinking") continue;
		if (block.type === "text" && typeof block.text === "string") {
			blocks.push({ type: "text", text: block.text });
			continue;
		}
		if (block.type === "image") {
			if (typeof block.data !== "string" || !validBase64(block.data) || typeof block.mimeType !== "string" || !block.mimeType.startsWith("image/")) {
				throw makeError("protocol", `Cannot preserve ${role} image block ${index}: expected complete base64 image data and MIME type`);
			}
			const attachmentId = attachments.length + 1;
			blocks.push({ type: "image", attachmentId });
			attachments.push({ type: "image", mimeType: block.mimeType, data: block.data, attachmentId, role });
			continue;
		}
		if (block.type === "toolCall") {
			if (typeof block.id !== "string" || typeof block.name !== "string" || !isObject(block.arguments)) {
				throw makeError("protocol", `Cannot preserve ${role} toolCall block ${index}`);
			}
			blocks.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments });
			continue;
		}
		throw makeError("protocol", `Cannot preserve unsupported ${role} history block type ${String(block.type)}`);
	}
	return blocks;
}

function projectContext(context: TranscriptContext, tools: any[]): PromptProjection {
	if (!Array.isArray(context?.messages)) throw makeError("protocol", "Pi did not provide a complete message history");
	const toolCatalog = tools.map((tool, index) => {
		if (!isObject(tool) || typeof tool.name !== "string" || !tool.name) {
			throw makeError("configuration", `Pi tool catalog entry ${index} has no valid name`);
		}
		const parameters = tool.parameters ?? tool.inputSchema ?? tool.schema;
		if (!isObject(parameters)) throw makeError("configuration", `Pi tool ${tool.name} has no serializable parameter schema`);
		return { name: tool.name, description: typeof tool.description === "string" ? tool.description : "", parameters };
	});
	const attachments: Array<Record<string, unknown>> = [];
	const history: Array<Record<string, unknown>> = [];
	for (const message of context.messages) {
		if (!isObject(message)) throw makeError("protocol", "Pi message history contains a non-object entry");
		const role = message.role;
		if (role === "system") continue;
		const blocks = messageBlocks({ content: message.content }, role, attachments);
		if (role === "toolResult") {
			history.push({ role, toolCallId: message.toolCallId, name: message.toolName, isError: message.isError, blocks });
		} else {
			history.push({ role, blocks });
		}
	}
	const catalogJson = JSON.stringify(toolCatalog);
	const assignment = getCurrentSystemPrompt(context.messages);
	const brief = [
		"You are the agentic model selected in Pi. Work only from the supplied Pi conversation and tool catalog.",
		"Do not read or modify files, run commands, access URLs, or use MCP inside AGY. Pi owns every real tool call, its approvals, side effects, results, and audit trail.",
		"If a Pi tool is needed, return exactly one envelope and no surrounding prose: <pi-tool-call> followed by one JSON object with exactly the keys name and arguments, then </pi-tool-call>. The name must be copied exactly from the catalog; arguments must be a JSON object matching its schema. Pi will validate and execute it. Never claim a tool ran before its Pi result appears in the next history.",
		"Return the final response as ordinary text. ACP-native tool calls are not supported.",
		assignment || "Role: agentic coding assistant operating through Pi's native tool loop.",
		`Allowed Pi tools (JSON Schema): ${catalogJson}`,
	].join("\n");
	const prompt: Array<Record<string, unknown>> = [
		{ type: "text", text: `<agy-brief>\n${brief}\n</agy-brief>\n<pi-history-json>\n${JSON.stringify(history)}\n</pi-history-json>` },
	];
	for (const attachment of attachments) {
		prompt.push({ type: "text", text: `Pi history image attachment ${attachment.attachmentId} (${attachment.role}) follows without transformation.` });
		prompt.push({ type: "image", mimeType: attachment.mimeType, data: attachment.data });
	}
	return { prompt, toolCatalog };
}

function assertOptionValue(options: any[], configId: string, value: string, category: string): any[] {
	const option = options.find(candidate => candidate?.id === configId);
	if (!option || option.type !== "select" || !optionValues(option).includes(value) || option.currentValue !== value) {
		throw makeError("configuration", `AGY did not confirm ${category} value ${value} through session/set_config_option`);
	}
	return options;
}

function outputResult(text: string, toolCatalog: PromptProjection["toolCatalog"]): { text: string } | { toolCall: { id: string; name: string; arguments: ToolCall["arguments"] } } {
	const trimmed = text.trim();
	const hasEnvelopeMarker = text.includes(TOOL_CALL_OPEN) || text.includes(TOOL_CALL_CLOSE);
	if (!hasEnvelopeMarker) return { text };
	if (!trimmed.startsWith(TOOL_CALL_OPEN) || !trimmed.endsWith(TOOL_CALL_CLOSE) || trimmed.indexOf(TOOL_CALL_OPEN) !== trimmed.lastIndexOf(TOOL_CALL_OPEN) || trimmed.indexOf(TOOL_CALL_CLOSE) !== trimmed.lastIndexOf(TOOL_CALL_CLOSE)) {
		throw makeError("invalid-tool-request", "AGY returned a malformed Pi tool-call envelope");
	}
	const payload = trimmed.slice(TOOL_CALL_OPEN.length, -TOOL_CALL_CLOSE.length).trim();
	let parsed: any;
	try {
		parsed = JSON.parse(payload);
	} catch {
		throw makeError("invalid-tool-request", "AGY returned invalid JSON in its Pi tool-call envelope");
	}
	if (!isObject(parsed) || Object.keys(parsed).length !== 2 || typeof parsed.name !== "string" || !isObject(parsed.arguments)) {
		throw makeError("invalid-tool-request", "AGY tool-call envelope must contain exactly name and object-valued arguments");
	}
	if (!toolCatalog.some(tool => tool.name === parsed.name)) {
		throw makeError("invalid-tool-request", `AGY requested a tool not present in the Pi catalog: ${parsed.name}`);
	}
	return { toolCall: { id: `agy-${crypto.randomUUID()}`, name: parsed.name, arguments: parsed.arguments } };
}

function isToolChoiceNone(value: unknown): boolean {
	return value === "none" || (isObject(value) && value.type === "none");
}


async function runAgySession(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, onText: (output: string) => void): Promise<AgyResult> {
	const tools = getCurrentTools(context.messages);
	if (!tools.length || isToolChoiceNone((options as { toolChoice?: unknown } | undefined)?.toolChoice)) throw makeError("configuration", "AGY requires Pi tools");
	const projection = projectContext(context, tools);
	const initial = { prompt: projection.prompt };
	const payload: unknown = (await options?.onPayload?.(initial, model)) ?? initial;
	if (options?.signal?.aborted) throw makeError("cancelled", "AGY request cancelled before process startup");
	if (!isObject(payload) || !Array.isArray(payload.prompt) || !payload.prompt.length || payload.prompt.some((block: unknown) =>
		!isObject(block) || (block.type !== "text" && block.type !== "image") ||
		(block.type === "text" ? typeof block.text !== "string" : typeof block.mimeType !== "string" || typeof block.data !== "string")
	)) throw makeError("configuration", "Pi pre-send hook blocked or returned an invalid AGY request");
	const hasImages = payload.prompt.some((block: unknown) => isObject(block) && block.type === "image");
	const requestBytes = Buffer.byteLength(JSON.stringify(payload.prompt), "utf8");
	if (requestBytes + OUTPUT_RESERVE_BYTES > MAX_CONTEXT_BYTES) {
		throw makeError("budget", `AGY prompt exceeds the local ${MAX_CONTEXT_BYTES}-byte budget including output reserve; history was not sent`);
	}

	let output = "";
	return withSession(options?.signal, async (session, request, images) => {
		if (hasImages && !images) throw makeError("configuration", "AGY does not support image prompts");
		const { sessionId } = session;
		let currentOptions = configOptions(session);
		const selectedModelOption = modelOption(currentOptions);
		if (!selectedModelOption || selectedModelOption.type !== "select" || typeof selectedModelOption.id !== "string") {
			throw makeError("configuration", "AGY session/new did not expose a selectable model option");
		}
		if (!optionValues(selectedModelOption).includes(model.id)) {
			throw makeError("configuration", `AGY ACP did not offer base catalog model ${model.id}`);
		}
		if (selectedModelOption.currentValue !== model.id) {
			const changed = await request("session/set_config_option", {
				sessionId,
				configId: selectedModelOption.id,
				value: model.id,
			}, SESSION_DEADLINE_MS);
			currentOptions = configOptions(changed);
			assertOptionValue(currentOptions, selectedModelOption.id, model.id, "model");
		}
		const requestedEffort = options?.reasoning;
		const selectedEffortOption = effortOption(currentOptions);
		if (requestedEffort && selectedEffortOption) {
			const offered = optionValues(selectedEffortOption);
			if (!offered.includes(requestedEffort)) {
				throw makeError("configuration", `AGY did not offer requested thought level ${requestedEffort} for ${model.id}`);
			}
			if (selectedEffortOption.currentValue !== requestedEffort) {
				const changed = await request("session/set_config_option", {
					sessionId,
					configId: selectedEffortOption.id,
					value: requestedEffort,
				}, SESSION_DEADLINE_MS);
				currentOptions = configOptions(changed);
				assertOptionValue(currentOptions, selectedEffortOption.id, requestedEffort, "thought level");
			}
		} else if (requestedEffort) {
			throw makeError("configuration", `AGY exposes no thought-level option for requested effort ${requestedEffort}`);
		}
		const promptParams = { sessionId, prompt: payload.prompt };
		// ACP has no HTTP headers; session setup and model selection have succeeded.
		await options?.onResponse?.({ status: 200, headers: {} }, model);
		const response = await request("session/prompt", promptParams, PROMPT_DEADLINE_MS);
		if (response?.stopReason === "cancelled") throw makeError("cancelled", "AGY ACP prompt was cancelled");
		if (response?.stopReason === "refusal") throw makeError("refusal", "AGY refused the prompt");
		if (response?.stopReason === "max_tokens") throw makeError("budget", "AGY ACP reached its output limit; the response was not treated as complete");
		if (response?.stopReason !== "end_turn") throw makeError("protocol", `AGY ACP returned unsupported stopReason ${String(response?.stopReason)}`);
		if (options?.signal?.aborted) throw makeError("cancelled", "AGY request was cancelled");
		return outputResult(output, projection.toolCatalog);
	}, delta => {
		output += delta;
		if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) throw makeError("budget", "AGY output exceeds 64 KiB");
		onText(output);
	});
}
const emptyUsage = (): AssistantMessage["usage"] => ({
	// ACP does not guarantee per-request input/output, cache, or separately billed cost.
	// The Pi stream contract requires numeric fields; these are not AGY measurements.
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function streamingResult(stream: AssistantMessageEventStream, model: Model<Api>) {
	const message: AssistantMessage = {
		role: "assistant", content: [], api: model.api, provider: model.provider,
		model: model.id, usage: emptyUsage(), stopReason: "stop", timestamp: Date.now(),
	};
	stream.push({ type: "start", partial: message });
	function text(output: string, complete = false) {
		if (!complete && (!output.trimStart() || TOOL_CALL_OPEN.startsWith(output.trimStart()) ||
			output.trimStart().startsWith(TOOL_CALL_OPEN))) return;
		let block = message.content[0];
		if (!block) {
			block = { type: "text", text: "" };
			message.content.push(block);
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
		}
		if (block.type !== "text") return;
		const delta = output.slice(block.text.length);
		if (delta) {
			block.text = output;
			stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
		}
		if (complete) stream.push({ type: "text_end", contentIndex: 0, content: output, partial: message });
	}
	return {
		text,
		finish(result: AgyResult) {
			const reason = "text" in result ? "stop" : "toolUse";
			message.stopReason = reason;
			if ("text" in result) text(result.text, true);
			else {
				const call = { type: "toolCall" as const, ...result.toolCall };
				message.content.push(call);
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.arguments), partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
			}
			stream.push({ type: "done", reason, message });
		},
	};
}

function pushAssistantError(stream: AssistantMessageEventStream, model: Model<Api>, error: unknown): void {
	const failure = error instanceof AgyError ? error : makeError("upstream", "AGY request failed; check the official CLI installation");
	const reason = failure.kind === "cancelled" ? "aborted" : "error";
	const message: AssistantMessage = {
		role: "assistant", content: [], api: model.api, provider: model.provider,
		model: model.id, timestamp: Date.now(), stopReason: reason, errorMessage: failure.message,
		usage: emptyUsage(),
	};
	stream.push({ type: "error", reason, error: message });
}


export default function agyExtension(pi: ExtensionAPI): void {
	pi.registerCommand("agy-models", {
		description: "Check which Pi models the official agy ACP session offers",
		async handler(_args, ctx) {
			try {
				const models = await withSession(ctx.signal, async session => {
					const offered = optionValues(modelOption(configOptions(session)));
					return MODEL_IDS.filter(id => offered.includes(id));
				});
				ctx.ui.notify(models.map(id => `agy/${id}`).join("\n") || "No matching ACP models", "info");
			} catch (error) {
				ctx.ui.notify(error instanceof AgyError ? error.message : "AGY model discovery failed", "error");
			}
		},
	});
	pi.registerProvider(PROVIDER, {
		name: "Antigravity (agy ACP)", baseUrl: "acp://agy", apiKey: "agy-acp-placeholder", authHeader: false, api: API,
		models: MODEL_IDS.map(id => ({
			id, name: id, reasoning: false, input: ["text", "image"], contextWindow: 131072, maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const result = streamingResult(stream, model);
			void runAgySession(model, context, options, result.text).then(
				value => result.finish(value),
				error => pushAssistantError(stream, model, error),
			);
			return stream;
		},
	});
}
