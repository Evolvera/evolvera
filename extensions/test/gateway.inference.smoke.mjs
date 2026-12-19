import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { establishIsolation } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const retryModule = await import(pathToFileURL(path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
const { GatewayCatalogStore, projectGatewayCatalog } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
const { createGatewayInferenceLedger, computeGatewayIdempotencyKey } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference.ts"));
const {
  monitorGatewayStream, createStreamTrace, GATEWAY_RETRYABLE_TEXT_PATTERNS,
  sanitizeGatewayErrorText, finalizeGatewayErrorMessage,
  describeGatewayHttpError, describeGatewayLocalDenial, describeGatewayStreamFailure,
  describeGatewayCancellation, describeGatewayUnexpectedFailure,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const TOKEN_A = "synthetic-inference-token-a";
const TOKEN_B = "synthetic-inference-token-b";
const ACCOUNT_A = "a".repeat(64);
const ACCOUNT_B = "b".repeat(64);
const IDENTITY_A = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const IDENTITY_B = { issuer: "synthetic-issuer", identity: "bruno@example.invalid", organization: "org-b", device: "device-b" };
const encoder = new TextEncoder();

function route(overrides) {
  return {
    context: 100000, max_output: 4096, input: ["text", "image"], efforts: ["low", "medium", "high"],
    fast: false, persistent: false, ...overrides,
  };
}
const routesAll = [
  route({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" }),
  route({ route_id: "route-resp-b", provider: "openai", model: "gpt-6.3-astra-b", name: "GPT Astra B", operation: "responses" }),
  route({ route_id: "route-msg-a", provider: "anthropic", model: "claude-sonnet-5-5", name: "Claude", operation: "messages" }),
  route({ route_id: "route-chat-a", provider: "openrouter", model: "openai/gpt-6.3-astra", name: "Chat", operation: "chat-completions" }),
];
const providersAll = [
  { id: "openai", health: "healthy", operations: ["responses"] },
  { id: "anthropic", health: "healthy", operations: ["messages"] },
  { id: "openrouter", health: "healthy", operations: ["chat-completions"] },
];
const toolDef = {
  name: "read",
  description: "Read a synthetic file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function user(text, extra = {}) {
  return { role: "user", content: text, timestamp: 2, ...extra };
}
function systemContext(messages, tools, prompt = "Synthetic system prompt.") {
  return { messages: [{ role: "system", content: prompt, timestamp: 1, ...(tools ? { toolsAdded: tools } : {}) }, ...messages] };
}
function sse(chunks, headers = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function createHarness(options = {}) {
  const credential = options.credential ?? TOKEN_A;
  const account = options.account ?? ACCOUNT_A;
  const identity = options.identity ?? IDENTITY_A;
  const routes = options.routes ?? routesAll;
  const providers = options.providers ?? providersAll;
  const profile = { origin: ORIGIN, account, credential };
  const simulator = createGatewaySimulator({ accounts: [{ credential, profile: identity, providers, routes }, ...(options.extraAccounts ?? [])] });
  const store = new GatewayCatalogStore();
  const projection = projectGatewayCatalog(routes, { origin: ORIGIN });
  store.commit({ profile, revision: "rev-inference-1", fetchedAt: Date.now(), providers, routes, models: projection.models, excluded: projection.excluded });
  const ledger = createGatewayInferenceLedger();
  const state = { active: true, profile, controller: new AbortController() };
  const callbacks = { unauthorized: [], forbidden: [] };
  const host = {
    catalog: store,
    async activeProfile() { return state.profile; },
    isProfileActive(candidate) {
      return state.active && !!state.profile && state.profile.origin === candidate.origin
        && state.profile.account === candidate.account && state.profile.credential === candidate.credential;
    },
    clientFor() { throw new Error("Synthetic host does not use the catalog client for inference."); },
    async onUnauthorized(error, candidate) {
      callbacks.unauthorized.push({ code: error.code, account: candidate.account });
      if (state.profile?.account === candidate.account) store.invalidateForProfile(candidate);
    },
    async onForbidden(error, candidate) {
      callbacks.forbidden.push({ code: error.code, account: candidate.account });
      if (state.profile?.account === candidate.account) store.invalidateForProfile(candidate);
    },
    inference: {
      ledger,
      fetchImpl: options.fetchImpl ?? simulator.fetch,
      signal: () => state.controller.signal,
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    },
  };
  const provider = createGatewayProvider(host);
  const model = (routeId) => {
    const found = store.models().find((entry) => entry.route.route_id === routeId);
    if (!found) throw new Error(`Synthetic harness has no model ${routeId}.`);
    return found;
  };
  const run = async (routeId, context, requestOptions = {}) => {
    const events = [];
    const stream = provider.streamSimple(model(routeId), context, {
      apiKey: state.profile?.credential ?? credential, sessionId: "synthetic-session", ...requestOptions,
    });
    for await (const event of stream) events.push(event);
    const last = events.at(-1);
    const result = await stream.result().catch(() => undefined);
    if (last && (last.type === "done" || last.type === "error")) {
      assert.equal(result, last.type === "done" ? last.message : last.error, "stream result did not match its terminal event");
    }
    return { events, last, result, requests: simulator.inferenceRequests(), ledger: ledger.latest() };
  };
  return { profile, simulator, store, ledger, host, provider, model, run, state, callbacks };
}


function assertNonRetryableMessage(errorMessage, label) {
  assert.equal(typeof errorMessage, "string", `${label}: missing error message`);
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${errorMessage}`);
  }
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage }), false, `${label}: PI classifier accepted retry: ${errorMessage}`);
  assert.equal(/billing/i.test(errorMessage), true, `${label}: missing non-retryable billing marker: ${errorMessage}`);
  assert.equal(/no automatic retry/i.test(errorMessage), true, `${label}: missing no automatic retry marker: ${errorMessage}`);
}

function assertEventInvariants(events, expectTerminal = "done") {
  assert.equal(events[0]?.type, "start", "stream did not start with start");
  assert.equal(events.filter((event) => event.type === "start").length, 1, "stream emitted more than one start");
  const terminals = events.filter((event) => event.type === "done" || event.type === "error");
  assert.equal(terminals.length, 1, "stream must emit exactly one done or error");
  assert.equal(events.at(-1), terminals[0], "terminal event must be last");
  assert.equal(terminals[0].type, expectTerminal);
  const open = new Map();
  for (const event of events) {
    const match = /^(text|thinking|toolcall)_(start|delta|end)$/.exec(event.type);
    if (!match) continue;
    const [, kind, phase] = match;
    if (phase === "start") {
      assert.equal(open.has(event.contentIndex), false, `duplicate ${kind} start at ${event.contentIndex}`);
      open.set(event.contentIndex, kind);
    } else {
      assert.equal(open.get(event.contentIndex), kind, `${event.type} without matching start at ${event.contentIndex}`);
      if (phase === "end") open.delete(event.contentIndex);
    }
  }
  if (expectTerminal === "done") assert.equal(open.size, 0, "content events are not balanced");
}

function responsesSse({ text = "Hello", usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, id = "resp_1", extra = "" } = {}) {
  const items = [];
  const chunks = [frames([["", { type: "response.created", response: { id } }]])];
  if (text) {
    chunks.push(frames([["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } }]]));
    chunks.push(frames([["", { type: "response.output_text.delta", output_index: 0, delta: text.slice(0, 2) }]]));
    chunks.push(frames([["", { type: "response.output_text.delta", output_index: 0, delta: text.slice(2) }]]));
    chunks.push(frames([["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] } }]]));
    items.push({ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] });
  }
  if (extra) chunks.push(extra);
  chunks.push(frames([["", { type: "response.completed", response: { id, status: "completed", output: items, ...(usage ? { usage } : {}) } }]]));
  return chunks;
}

function normalizeContent(content) {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") return { type: "thinking", thinking: block.thinking };
    if (block.type === "toolCall") return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
    return { type: block.type };
  });
}
function normalizeUsage(usage) {
  return {
    input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, totalTokens: usage.totalTokens,
  };
}
function byteChunks(text, size) {
  const bytes = encoder.encode(text);
  const chunks = [];
  for (let index = 0; index < bytes.length; index += size) chunks.push(bytes.slice(index, index + size));
  return chunks;
}
function streamingResponse(chunks, headers = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}

console.log("gateway inference smoke: incremental stream, request contract and ledger");
{
  const harness = createHarness();
  const gate = createGate();
  const order = [];
  harness.simulator.setInference(() => {
    const chunks = responsesSse({ text: "Hello" });
    return new Response(new ReadableStream({
      async start(controller) {
        for (const chunk of chunks.slice(0, 3)) controller.enqueue(encoder.encode(chunk));
        order.push("producer-first-chunks");
        await gate.promise;
        for (const chunk of chunks.slice(3)) controller.enqueue(encoder.encode(chunk));
        order.push("producer-rest");
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req-stream-1", "x-gateway-cursor": "cursor-7" } });
  });
  const safety = setTimeout(() => { order.push("timeout"); gate.release(); }, 4_000);
  const events = [];
  const stream = harness.provider.streamSimple(harness.model("route-resp-a"), systemContext([user("Say hello")]), {
    apiKey: TOKEN_A, sessionId: "synthetic-session",
  });
  for await (const event of stream) {
    events.push(event);
    if (event.type === "text_delta" && !order.includes("delta-seen")) {
      order.push("delta-seen");
      gate.release();
    }
  }
  clearTimeout(safety);
  assert.equal(order.includes("timeout"), false, "first delta never arrived before the stream end");
  assert.ok(order.indexOf("delta-seen") < order.indexOf("producer-rest"), "first delta arrived only after the producer finished");
  assertEventInvariants(events, "done");
  assert.equal(events.filter((event) => event.type === "text_delta").map((event) => event.delta).join(""), "Hello");
  const done = events.at(-1);
  assert.equal(done.reason, "stop");
  assert.equal(done.message.provider, "gateway");
  assert.equal(done.message.model, harness.model("route-resp-a").id);
  assert.equal(done.message.responseId, "resp_1");
  assert.equal(done.message.usage.input, 10);
  assert.equal(done.message.usage.output, 5);
  assert.equal(done.message.usage.totalTokens, 15);
  assert.equal(done.message.diagnostics, undefined);
  const request = harness.simulator.inferenceRequests().at(-1);
  assert.equal(harness.simulator.inferenceRequests().length, 1);
  assert.equal(request.provider, "openai");
  assert.equal(request.operation, "responses");
  assert.equal(request.routeId, "route-resp-a");
  assert.equal(request.authorization, `Bearer ${TOKEN_A}`);
  assert.equal(request.accept, "text/event-stream");
  assert.equal(request.requestId.length > 0, true);
  assert.notEqual(request.requestId, request.idempotencyKey);
  assert.match(request.idempotencyKey, /^pi-[a-f0-9]{40}$/);
  assert.equal(request.body.model, "gpt-6.3-astra");
  assert.equal(request.body.stream, true);
  assert.equal(request.body.store, false);
  assert.equal(request.body.input.length, 2);
  assert.equal(request.body.input[0].role, "developer");
  assert.equal(request.body.input[1].role, "user");
  assert.equal(request.rawBody.includes(TOKEN_A), false, "device credential leaked into the request body");
  assert.equal(request.rawBody.includes(ACCOUNT_A), false, "profile account leaked into the request body");
  assert.equal(request.rawBody.includes("ana@example.invalid"), false, "user identity leaked into the request body");
  const record = harness.ledger.latest();
  assert.equal(record.status, "completed");
  assert.equal(record.mode, "stream");
  assert.equal(record.logicalId, "req-stream-1");
  assert.equal(record.requestId, request.requestId);
  assert.equal(record.idempotencyKey, request.idempotencyKey);
  assert.equal(record.stepId, record.id);
  assert.equal(request.idempotencyKey, computeGatewayIdempotencyKey(ACCOUNT_A, record.route, record.stepId, request.rawBody));
  assert.equal(record.cursor, "cursor-7");
  assert.equal(record.account, ACCOUNT_A);
  assert.deepEqual(record.route, { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" });
  assert.equal(record.usage.reported, true);
  assert.equal(record.usage.input, 10);
  assert.equal(record.usage.output, 5);
  assert.ok(record.eventCount > 0);
  assert.equal(record.diagnostic, undefined);
  console.log("  incremental stream, request headers and ledger ok");
}

console.log("gateway inference smoke: JSON and stream paths are equivalent");
{
  const cases = [
    {
      name: "responses",
      routeId: "route-resp-a",
      stream: () => sse([
        frames([["", { type: "response.created", response: { id: "resp_1" } }]]),
        frames([["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } }]]),
        frames([["", { type: "response.output_text.delta", output_index: 0, delta: "Olá" }]]),
        frames([["", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Olá" }] } }]]),
        frames([["", { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" } }]]),
        frames([["", { type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"path\":" }]]),
        frames([["", { type: "response.function_call_arguments.delta", output_index: 1, delta: "\"a.txt\"}" }]]),
        frames([["", { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{\"path\":\"a.txt\"}" } }]]),
        frames([["", { type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]]),
      ], { "x-request-id": "req-resp" }),
      json: () => Response.json({
        id: "resp_1", status: "completed",
        output: [
          { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Olá" }] },
          { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{\"path\":\"a.txt\"}" },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }, { headers: { "x-request-id": "req-resp-json" } }),
      expected: [{ type: "text", text: "Olá" }, { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.txt" } }],
      stop: "toolUse",
    },
    {
      name: "messages",
      routeId: "route-msg-a",
      stream: () => sse([
        frames([["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 12, output_tokens: 1 } } }]]),
        frames([["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]]),
        frames([["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Olá" } }]]),
        frames([["content_block_stop", { type: "content_block_stop", index: 0 }]]),
        frames([["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "read", input: {} } }]]),
        frames([["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\":" } }]]),
        frames([["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"b.txt\"}" } }]]),
        frames([["content_block_stop", { type: "content_block_stop", index: 1 }]]),
        frames([["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } }]]),
        frames([["message_stop", { type: "message_stop" }]]),
      ], { "x-request-id": "req-msg" }),
      json: () => Response.json({
        id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "Olá" }, { type: "tool_use", id: "toolu_9", name: "read", input: { path: "b.txt" } }],
        stop_reason: "tool_use", usage: { input_tokens: 12, output_tokens: 7 },
      }, { headers: { "x-request-id": "req-msg-json" } }),
      expected: [{ type: "text", text: "Olá" }, { type: "toolCall", id: "toolu_9", name: "read", arguments: { path: "b.txt" } }],
      stop: "toolUse",
    },
    {
      name: "chat-completions",
      routeId: "route-chat-a",
      stream: () => sse([
        `data: ${JSON.stringify({ id: "chat_1", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { role: "assistant", content: "Olá" } }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chat_1", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_c1", type: "function", function: { name: "read", arguments: "{\"path\":" } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chat_1", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"c.txt\"}" } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chat_1", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chat_1", model: "openai/gpt-6.3-astra", choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`,
        "data: [DONE]\n\n",
      ], { "x-request-id": "req-chat" }),
      json: () => Response.json({
        id: "chat_1", object: "chat.completion", model: "openai/gpt-6.3-astra",
        choices: [{
          index: 0,
          message: { role: "assistant", content: "Olá", tool_calls: [{ id: "call_c1", type: "function", function: { name: "read", arguments: "{\"path\":\"c.txt\"}" } }] },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }, { headers: { "x-request-id": "req-chat-json" } }),
      expected: [{ type: "text", text: "Olá" }, { type: "toolCall", id: "call_c1", name: "read", arguments: { path: "c.txt" } }],
      stop: "toolUse",
    },
  ];
  for (const entry of cases) {
    const harness = createHarness();
    const context = systemContext([user("hi")], [toolDef]);
    harness.simulator.setInference(entry.stream);
    const streamed = await harness.run(entry.routeId, context);
    assertEventInvariants(streamed.events, "done");
    const jsonHarness = createHarness();
    jsonHarness.simulator.setInference(entry.json);
    const json = await jsonHarness.run(entry.routeId, context);
    assertEventInvariants(json.events, "done");
    for (const result of [streamed, json]) {
      const done = result.last;
      assert.equal(done.type, "done");
      assert.equal(done.message.stopReason, entry.stop, `${entry.name} stop reason`);
      assert.deepEqual(normalizeContent(done.message.content), entry.expected, `${entry.name} content`);
      assert.equal(result.ledger.status, "completed");
    }
    assert.equal(streamed.ledger.mode, "stream");
    assert.equal(json.ledger.mode, "json");
    assert.deepEqual(normalizeUsage(streamed.last.message.usage), normalizeUsage(json.last.message.usage), `${entry.name} usage equivalence`);
    assert.deepEqual(streamed.last.message.content.map((b) => b.type), json.last.message.content.map((b) => b.type));
    assert.equal(json.requests[0].body.model, streamed.requests[0].body.model);
  }
  console.log("  JSON and stream equivalence ok");
}

console.log("gateway inference smoke: fragmented UTF-8 in SSE and JSON bodies");
{
  const text = "Olá ção 🚀 fim";
  const messageSse = [
    ["message_start", { type: "message_start", message: { id: "msg_utf8", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 3, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }],
    ["message_stop", { type: "message_stop" }],
  ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  const harness = createHarness();
  harness.simulator.setInference(() => streamingResponse(byteChunks(messageSse, 5), { "x-request-id": "req-utf8" }));
  const streamed = await harness.run("route-msg-a", systemContext([user("hi")]));
  assertEventInvariants(streamed.events, "done");
  assert.equal(streamed.last.message.content[0].text, text, "fragmented UTF-8 SSE lost characters");
  const jsonBody = JSON.stringify({
    id: "msg_utf8", type: "message", role: "assistant", model: "claude-sonnet-5-5",
    content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 },
  });
  const jsonHarness = createHarness();
  jsonHarness.simulator.setInference(() => new Response(new ReadableStream({
    start(controller) {
      for (const bytes of byteChunks(jsonBody, 3)) controller.enqueue(bytes);
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "x-request-id": "req-utf8-json" } }));
  const json = await jsonHarness.run("route-msg-a", systemContext([user("hi")]));
  assertEventInvariants(json.events, "done");
  assert.equal(json.last.message.content[0].text, text, "fragmented UTF-8 JSON lost characters");
  assert.equal(json.last.message.usage.input, 3);
  console.log("  fragmented UTF-8 ok");
}

console.log("gateway inference smoke: fragmented tool arguments, callbacks and tool continuation");
{
  const harness = createHarness();
  const payloads = [];
  const responses = [];
  const providerEvents = [];
  const toolSse = frames([
    ["", { type: "response.created", response: { id: "resp_tool" } }],
    ["", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_9", call_id: "call_abc", name: "read", arguments: "" } }],
    ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"path\":" }],
    ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: "\"notes" }],
    ["", { type: "response.function_call_arguments.delta", output_index: 0, delta: ".txt\"}" }],
    ["", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_9", call_id: "call_abc", name: "read", arguments: "{\"path\":\"notes.txt\"}" } }],
    ["", { type: "response.completed", response: { id: "resp_tool", status: "completed", output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } }],
  ]);
  harness.simulator.setInference(() => sse([toolSse], { "x-request-id": "req-tool" }));
  const result = await harness.run("route-resp-a", systemContext([user("read notes.txt")], [toolDef]), {
    onPayload: (payload) => {
      payloads.push(JSON.parse(JSON.stringify(payload)));
      return { ...payload, metadata: { probe: "synthetic" } };
    },
    onResponse: (response) => { responses.push(response); },
    onProviderStreamEvent: (data) => { providerEvents.push(data); },
  });
  assertEventInvariants(result.events, "done");
  const starts = result.events.filter((event) => event.type === "toolcall_start");
  const ends = result.events.filter((event) => event.type === "toolcall_end");
  assert.equal(starts.length, 1, "fragmented tool started more than once");
  assert.equal(ends.length, 1, "fragmented tool was released more than once");
  assert.equal(result.events.filter((event) => event.type === "toolcall_delta").length, 3);
  assert.deepEqual(ends[0].toolCall, { type: "toolCall", id: "call_abc|fc_9", name: "read", arguments: { path: "notes.txt" } });
  assert.equal(result.last.type, "done");
  assert.equal(result.last.message.stopReason, "toolUse");
  assert.equal(result.last.message.content.length, 1);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].model, "gpt-6.3-astra");
  assert.equal(payloads[0].stream, true);
  assert.equal(result.requests.at(-1).rawBody.includes("\"probe\":\"synthetic\""), true, "onPayload replacement was not sent");
  assert.equal(responses.length, 1);
  assert.equal(responses[0].status, 200);
  assert.equal(responses[0].headers["x-request-id"], "req-tool");
  assert.equal(providerEvents.some((event) => event?.type === "response.created"), true);
  assert.equal(providerEvents.some((event) => event?.type === "response.function_call_arguments.delta"), true);
  assert.equal(result.ledger.diagnostic, undefined);

  const assistantMessage = {
    role: "assistant", content: result.last.message.content, api: "openai-responses", provider: "gateway",
    model: harness.model("route-resp-a").id, timestamp: 3, usage: result.last.message.usage, stopReason: "toolUse",
  };
  const toolResult = {
    role: "toolResult", toolCallId: "call_abc|fc_9", toolName: "read", content: [{ type: "text", text: "notes-body" }], isError: false, timestamp: 4,
  };
  harness.simulator.setInference(() => sse(responsesSse({ text: "Done" }), { "x-request-id": "req-tool-2" }));
  const continuation = await harness.run("route-resp-a", systemContext([user("read notes.txt"), assistantMessage, toolResult], [toolDef]));
  assertEventInvariants(continuation.events, "done");
  const body = continuation.requests.at(-1).body;
  const call = body.input.find((item) => item?.type === "function_call");
  const output = body.input.find((item) => item?.type === "function_call_output");
  assert.equal(call.call_id, "call_abc");
  assert.equal(call.name, "read");
  assert.equal(output.call_id, "call_abc");
  assert.equal(JSON.stringify(output.output).includes("notes-body"), true);
  assert.notEqual(continuation.requests.at(-1).idempotencyKey, result.requests.at(-1).idempotencyKey);

  const anthropicHarness = createHarness();
  anthropicHarness.simulator.setInference(() => sse([frames([
    ["message_start", { type: "message_start", message: { id: "msg_tool", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 5, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_abc", name: "read", input: {} } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\":" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "\"notes.txt\"}" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } }],
    ["message_stop", { type: "message_stop" }],
  ])]));
  const anthropic = await anthropicHarness.run("route-msg-a", systemContext([user("read notes.txt")], [toolDef]));
  assertEventInvariants(anthropic.events, "done");
  assert.equal(anthropic.events.filter((event) => event.type === "toolcall_end").length, 1);
  assert.deepEqual(anthropic.events.find((event) => event.type === "toolcall_end").toolCall, { type: "toolCall", id: "toolu_abc", name: "read", arguments: { path: "notes.txt" } });
  const anthropicAssistant = {
    role: "assistant", content: anthropic.last.message.content, api: "anthropic-messages", provider: "gateway",
    model: anthropicHarness.model("route-msg-a").id, timestamp: 3, usage: anthropic.last.message.usage, stopReason: "toolUse",
  };
  const anthropicResult = { role: "toolResult", toolCallId: "toolu_abc", toolName: "read", content: [{ type: "text", text: "notes-body" }], isError: false, timestamp: 4 };
  anthropicHarness.simulator.setInference(() => sse([frames([
    ["message_start", { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 8, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }],
  ])]));
  const anthropicContinuation = await anthropicHarness.run("route-msg-a", systemContext([user("read notes.txt"), anthropicAssistant, anthropicResult], [toolDef]));
  const anthropicBody = anthropicContinuation.requests.at(-1).body;
  const toolUse = anthropicBody.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((block) => block?.type === "tool_use");
  const toolResultBlock = anthropicBody.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((block) => block?.type === "tool_result");
  assert.equal(toolUse.id, "toolu_abc");
  assert.equal(toolResultBlock.tool_use_id, "toolu_abc");
  assert.equal(JSON.stringify(toolResultBlock.content).includes("notes-body"), true);

  const chatHarness = createHarness();
  chatHarness.simulator.setInference(() => sse([
    `data: ${JSON.stringify({ id: "chat_tool", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_chat_1", type: "function", function: { name: "read", arguments: "{\"path\":" } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chat_tool", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"notes.txt\"}" } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chat_tool", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]));
  const chat = await chatHarness.run("route-chat-a", systemContext([user("read notes.txt")], [toolDef]));
  assertEventInvariants(chat.events, "done");
  assert.equal(chat.events.filter((event) => event.type === "toolcall_end").length, 1);
  assert.deepEqual(chat.events.find((event) => event.type === "toolcall_end").toolCall, { type: "toolCall", id: "call_chat_1", name: "read", arguments: { path: "notes.txt" } });
  const chatAssistant = {
    role: "assistant", content: chat.last.message.content, api: "openai-completions", provider: "gateway",
    model: chatHarness.model("route-chat-a").id, timestamp: 3, usage: chat.last.message.usage, stopReason: "toolUse",
  };
  const chatResult = { role: "toolResult", toolCallId: "call_chat_1", toolName: "read", content: [{ type: "text", text: "notes-body" }], isError: false, timestamp: 4 };
  chatHarness.simulator.setInference(() => sse([
    `data: ${JSON.stringify({ id: "chat_tool", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: { role: "assistant", content: "Done" } }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chat_tool", model: "openai/gpt-6.3-astra", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ]));
  const chatContinuation = await chatHarness.run("route-chat-a", systemContext([user("read notes.txt"), chatAssistant, chatResult], [toolDef]));
  const chatBody = chatContinuation.requests.at(-1).body;
  assert.equal(chatBody.messages.find((message) => message.role === "tool").tool_call_id, "call_chat_1");
  assert.equal(chatBody.messages.find((message) => message.role === "assistant").tool_calls[0].id, "call_chat_1");
  console.log("  fragmented tools, callbacks and tool continuation ok");
}

console.log("gateway inference smoke: cut stream and post-200 errors do not fabricate output or retry");
{
  const harness = createHarness();
  harness.simulator.setInference(() => sse(responsesSse({ text: "partial", usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 } }).slice(0, 3)));
  const cut = await harness.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(cut.events, "error");
  const error = cut.last.error;
  assert.equal(cut.last.reason, "error");
  assert.equal(error.stopReason, "error");
  assert.deepEqual(error.content, [], "cut stream kept partial final text or a false tool");
  assert.equal(error.errorMessage.includes("incomplete_response"), true);
  assert.equal(error.errorMessage.includes("after HTTP 200"), true);
  assert.equal(error.errorMessage.includes("no automatic retry"), true);
  assert.equal(error.errorMessage.includes("Idempotency-Key"), true);
  assert.equal(isRetryableAssistantError(error), false, "cut stream error was classified as retryable");
  assert.equal(cut.requests.length, 1, "cut stream triggered another request");
  const diagnostic = cut.ledger.diagnostic;
  assert.equal(cut.ledger.status, "error");
  assert.equal(diagnostic.phase, "incomplete");
  assert.equal(diagnostic.code, "incomplete_response");
  assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(diagnostic.recovery.retryable, false);
  assert.equal(diagnostic.requestId.length > 0, true);

  const anthropic = createHarness();
  anthropic.simulator.setInference(() => sse([frames([
    ["message_start", { type: "message_start", message: { id: "msg_cut", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 12, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_cut", name: "read", input: {} } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\":\"half" } }],
  ])]));
  const anthropicCut = await anthropic.run("route-msg-a", systemContext([user("hi")], [toolDef]));
  assertEventInvariants(anthropicCut.events, "error");
  assert.deepEqual(anthropicCut.last.error.content, [], "cut tool stream surfaced a false tool call");
  assert.equal(anthropicCut.last.error.usage.input, 12, "partial reported usage was lost on cut stream");
  assert.equal(anthropicCut.ledger.diagnostic.phase, "incomplete");
  assert.equal(anthropicCut.ledger.diagnostic.usage.reported, true);
  assert.equal(anthropicCut.ledger.diagnostic.usage.input, 12);
  assert.equal(isRetryableAssistantError(anthropicCut.last.error), false);

  const protocolCases = [
    {
      name: "responses error event",
      routeId: "route-resp-a",
      response: () => sse([frames([["", { type: "response.created", response: { id: "r1" } }], ["", { type: "error", code: "server_error", message: "upstream internal error rate limit 500" }]])]),
      nativeCode: "server_error",
      nativeMessage: "upstream internal error rate limit 500",
    },
    {
      name: "responses failed event",
      routeId: "route-resp-a",
      response: () => sse([frames([["", { type: "response.created", response: { id: "r1" } }], ["", { type: "response.failed", response: { status: "failed", error: { code: "upstream_error", message: "provider returned error" } } }]])]),
      nativeCode: "upstream_error",
      nativeMessage: "provider returned error",
    },
    {
      name: "anthropic error event",
      routeId: "route-msg-a",
      response: () => sse([frames([
        ["message_start", { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 2, output_tokens: 0 } } }],
        ["error", { type: "error", error: { type: "overloaded_error", message: "upstream overloaded" } }],
      ])]),
      nativeCode: "overloaded_error",
      nativeMessage: "upstream overloaded",
    },
    {
      name: "responses JSON error object",
      routeId: "route-resp-a",
      response: () => Response.json({ error: { code: "upstream_error", message: "failed mid-response" } }, { status: 200 }),
      nativeCode: "upstream_error",
      nativeMessage: "failed mid-response",
    },
    {
      name: "completions JSON error object",
      routeId: "route-chat-a",
      response: () => Response.json({ error: { code: "upstream_error", message: "chat failed mid-response" } }, { status: 200 }),
      nativeCode: "upstream_error",
      nativeMessage: "chat failed mid-response",
    },
  ];
  for (const entry of protocolCases) {
    const caseHarness = createHarness();
    caseHarness.simulator.setInference(entry.response);
    const result = await caseHarness.run(entry.routeId, systemContext([user("hi")]));
    assertEventInvariants(result.events, "error");
    assert.equal(result.events[0].type, "start", `${entry.name} did not start before the post-200 error`);
    const error = result.last.error;
    assert.deepEqual(error.content, []);
    assert.equal(error.stopReason, "error");
    assert.equal(error.errorMessage.includes("after HTTP 200"), true, entry.name);
    assert.equal(error.errorMessage.includes("Cause:"), true, `${entry.name} hid the cause`);
    assertNonRetryableMessage(error.errorMessage, entry.name);
    const diagnostic = result.ledger.diagnostic;
    assert.equal(result.ledger.status, "error");
    assert.equal(diagnostic.phase, "stream");
    assert.equal(diagnostic.code, "stream_error");
    assert.equal(diagnostic.nativeCode, entry.nativeCode);
    assert.equal(diagnostic.nativeMessage, entry.nativeMessage, `${entry.name} lost the raw cause in diagnostics`);
    assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
    assert.equal(caseHarness.simulator.inferenceRequests().length, 1, `${entry.name} sent more than one request`);
  }
  console.log("  cut stream and post-200 errors ok");
}

console.log("gateway inference smoke: pre-stream error classification");
{
  const cases = [
    {
      name: "budget_exhausted",
      status: 429,
      error: { code: "budget_exhausted", message: "A conexão tem US$ 12 livres; a reserva exige US$ 13.", binding_rule: "connection.week", retryable: false, request_id: "req43" },
      headers: { "retry-after": "3", "x-request-id": "req43" },
      expect: { code: "budget_exhausted", decision: "review-budget", includes: ["out of budget", "budget_exhausted", "HTTP 4xx", "connection.week", "No automatic retry", "billing"] },
    },
    {
      name: "rate_limited",
      status: 429,
      error: { code: "rate_limited", message: "Too many requests for this device.", retryable: true },
      headers: { "retry-after": "4", "x-request-id": "req-rate", "x-gateway-cursor": "cursor-rate" },
      expect: { code: "rate_limited", decision: "manual-retry", includes: ["capacity limit", "HTTP 4xx", "Retry after 4", "No automatic retry", "billing", "capacity deferral"] },
    },
    {
      name: "unauthorized",
      status: 401,
      error: { code: "unauthorized", message: "Synthetic credential rejected.", retryable: false },
      headers: { "x-request-id": "req-401" },
      expect: { code: "unauthorized", decision: "reauthenticate", includes: ["unauthorized", "HTTP 401", "reauthenticate", "No automatic retry", "billing"], callback: "unauthorized" },
    },
    {
      name: "forbidden",
      status: 403,
      error: { code: "forbidden", message: "Synthetic permission denied.", retryable: false },
      headers: { "x-request-id": "req-403" },
      expect: { code: "forbidden", decision: "review-access", includes: ["forbidden", "HTTP 403", "No automatic retry", "billing"], callback: "forbidden" },
    },
    {
      name: "unavailable",
      status: 503,
      error: { code: "unavailable", message: "Synthetic transient outage.", retryable: true },
      headers: { "x-request-id": "req-503" },
      expect: { code: "unavailable", decision: "manual-retry", includes: ["HTTP 5xx", "not ready", "No automatic retry", "billing"] },
    },
    {
      name: "invalid_request",
      status: 422,
      error: { code: "invalid_request", message: "Synthetic field rejected.", retryable: false },
      headers: {},
      expect: { code: "invalid_request", decision: "no-retry", includes: ["invalid_request", "HTTP 422", "billing"] },
    },
    {
      name: "idempotency_conflict",
      status: 409,
      error: { code: "idempotency_conflict", message: "Synthetic key conflict.", retryable: false },
      headers: {},
      expect: { code: "idempotency_conflict", decision: "no-retry", includes: ["idempotency_conflict", "HTTP 409", "billing"] },
    },
    {
      name: "stale_revision",
      status: 412,
      error: { code: "stale_revision", message: "Synthetic stale revision.", retryable: false },
      headers: {},
      expect: { code: "stale_revision", decision: "no-retry", includes: ["stale_revision", "HTTP 412", "billing"] },
    },
    {
      name: "http_error",
      status: 500,
      error: { code: "upstream_failure", message: "Synthetic upstream failed.", retryable: false },
      headers: {},
      expect: { code: "http_error", decision: "inspect-by-idempotency-key", includes: ["HTTP 5xx", "no automatic retry", "Billing may already be recorded"] },
    },
    {
      name: "redirect",
      status: 302,
      response: () => new Response(null, { status: 302, headers: { location: "https://other.synthetic.invalid/v1/inference/openai/responses" } }),
      expect: { code: "redirect", decision: "no-retry", includes: ["redirects are not followed", "billing"] },
    },
  ];
  for (const entry of cases) {
    const harness = createHarness();
    harness.simulator.setInference(() => entry.response
      ? entry.response()
      : Response.json({ error: entry.error }, { status: entry.status, headers: entry.headers }));
    const result = await harness.run("route-resp-a", systemContext([user("hi")]));
    assert.equal(result.events.length, 1, `${entry.name} emitted start or extra events for a pre-stream error`);
    assert.equal(result.last.type, "error");
    const error = result.last.error;
    assert.equal(error.stopReason, "error");
    assert.deepEqual(error.content, []);
    for (const fragment of entry.expect.includes) {
      assert.equal(error.errorMessage.includes(fragment), true, `${entry.name} message missing ${fragment}: ${error.errorMessage}`);
    }
    assertNonRetryableMessage(error.errorMessage, entry.name);
    const diagnostic = result.ledger.diagnostic;
    assert.equal(result.ledger.status, "error");
    assert.equal(diagnostic.phase, "pre-stream");
    assert.equal(diagnostic.code, entry.expect.code);
    assert.equal(diagnostic.retryable, false);
    if (entry.status !== undefined) assert.equal(diagnostic.status, entry.status, `${entry.name} diagnostic lost the HTTP status`);
    if (entry.error) assert.equal(diagnostic.nativeMessage, entry.error.message, `${entry.name} diagnostic lost the native cause`);
    assert.equal(diagnostic.recovery.decision, entry.expect.decision);
    assert.equal(diagnostic.recovery.retryable, false);
    assert.equal(diagnostic.recovery.automatic, false);
    assert.equal(harness.simulator.inferenceRequests().length, 1, `${entry.name} was retried inside the transport or SDK`);
    if (entry.expect.code === "rate_limited") {
      assert.equal(diagnostic.cursor, "cursor-rate");
      assert.equal(diagnostic.logicalId, "req-rate");
      assert.equal(diagnostic.retryAfter, "4");
      assert.equal(result.ledger.cursor, "cursor-rate");
    }
    if (entry.expect.callback === "unauthorized") {
      assert.equal(harness.callbacks.unauthorized.length, 1);
      assert.equal(harness.callbacks.unauthorized[0].code, "unauthorized");
      assert.equal(harness.store.current, undefined, "unauthorized inference did not invalidate the cached catalog");
    }
    if (entry.expect.callback === "forbidden") {
      assert.equal(harness.callbacks.forbidden.length, 1);
    }
  }

  const networkHarness = createHarness({ fetchImpl: async () => { throw new TypeError("synthetic fetch failed"); } });
  const network = await networkHarness.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(network.events.length, 1);
  assert.equal(network.last.error.errorMessage.includes("network"), true);
  assert.equal(network.last.error.errorMessage.includes("transport failed"), true);
  assert.equal(network.last.error.errorMessage.includes("Billing may already be recorded"), true);
  assertNonRetryableMessage(network.last.error.errorMessage, "network");
  assert.equal(network.ledger.diagnostic.nativeMessage, "synthetic fetch failed");
  assert.equal(isRetryableAssistantError(network.last.error), false);
  assert.equal(network.ledger.diagnostic.code, "network");
  assert.equal(network.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(network.ledger.diagnostic.recovery.retryable, false);
  assert.equal(network.ledger.diagnostic.recovery.automatic, false);

  const timeoutHarness = createHarness({
    timeoutMs: 30,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
    }),
  });
  const timeout = await timeoutHarness.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(timeout.events.length, 1);
  assert.equal(timeout.last.error.errorMessage.includes("deadline exceeded"), true);
  assert.equal(timeout.last.error.errorMessage.includes("Billing may already be recorded"), true);
  assertNonRetryableMessage(timeout.last.error.errorMessage, "timeout");
  assert.equal(isRetryableAssistantError(timeout.last.error), false);
  assert.equal(timeout.ledger.diagnostic.code, "timeout");
  assert.equal(timeout.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(timeout.ledger.diagnostic.recovery.retryable, false);
  assert.equal(timeout.ledger.diagnostic.recovery.automatic, false);
  console.log("  pre-stream error classification ok");
}

async function runDirect(harness, model, context, requestOptions = {}) {
  const events = [];
  const stream = harness.provider.streamSimple(model, context, {
    apiKey: harness.state.profile?.credential ?? TOKEN_A, sessionId: "synthetic-session", ...requestOptions,
  });
  for await (const event of stream) events.push(event);
  return { events, last: events.at(-1), ledger: harness.ledger.latest(), requests: harness.simulator.inferenceRequests() };
}

console.log("gateway inference smoke: local rejections send no request");
{
  const cases = [
    {
      name: "uncertified-operation",
      prepare(harness) {
        const model = harness.model("route-resp-a");
        return { model: { ...model, id: "cli/embeddings/route-embed", route: { ...model.route, operation: "embeddings", route_id: "route-embed" } }, context: systemContext([user("hi")]) };
      },
      code: "unsupported_operation",
      decision: "none",
      includes: ["not certified", "embeddings"],
    },
    {
      name: "uncertified-api",
      prepare(harness) {
        const model = harness.model("route-resp-a");
        return { model: { ...model, api: "anthropic-messages" }, context: systemContext([user("hi")]) };
      },
      code: "unsupported_operation",
      decision: "none",
      includes: ["not certified"],
    },
    {
      name: "missing-profile",
      prepare(harness) {
        harness.state.profile = undefined;
        return { model: harness.model("route-resp-a"), context: systemContext([user("hi")]) };
      },
      code: "authentication",
      decision: "reauthenticate",
      includes: ["no active profile", "/gateway login"],
    },
    {
      name: "credential-mismatch",
      prepare(harness) {
        return { model: harness.model("route-resp-a"), context: systemContext([user("hi")]), options: { apiKey: "other-credential" } };
      },
      code: "configuration",
      decision: "reauthenticate",
      includes: ["credential does not match"],
    },
    {
      name: "origin-mismatch",
      prepare(harness) {
        const model = harness.model("route-resp-a");
        return { model: { ...model, baseUrl: "https://other.synthetic.invalid" }, context: systemContext([user("hi")]) };
      },
      code: "configuration",
      decision: "none",
      includes: ["origin does not match"],
    },
    {
      name: "stale-route",
      prepare(harness) {
        const model = harness.model("route-resp-a");
        return { model: { ...model, id: "openai/responses/route-missing", route: { ...model.route, route_id: "route-missing" } }, context: systemContext([user("hi")]) };
      },
      code: "stale_route",
      decision: "none",
      includes: ["authorized catalog snapshot"],
    },
    {
      name: "profile-inactive",
      prepare(harness) {
        harness.state.active = false;
        return { model: harness.model("route-resp-a"), context: systemContext([user("hi")]) };
      },
      code: "profile_inactive",
      decision: "reauthenticate",
      includes: ["no longer active"],
    },
    {
      name: "missing-transcript",
      prepare(harness) {
        return { model: harness.model("route-resp-a"), context: undefined };
      },
      code: "invalid_request",
      decision: "none",
      includes: ["requires a request transcript"],
    },
    {
      name: "cleared-catalog",
      prepare(harness) {
        const model = harness.model("route-resp-a");
        harness.store.invalidate({ clearSnapshot: true });
        return { model, context: systemContext([user("hi")]) };
      },
      code: "stale_route",
      decision: "none",
      includes: ["authorized catalog snapshot"],
    },
  ];
  for (const entry of cases) {
    const harness = createHarness();
    const prepared = entry.prepare(harness);
    const result = await runDirect(harness, prepared.model, prepared.context, prepared.options);
    assert.equal(result.events.length, 1, `${entry.name} emitted more than one event`);
    assert.equal(result.last.type, "error");
    const error = result.last.error;
    assert.equal(error.stopReason, "error");
    assert.deepEqual(error.content, []);
    assert.equal(error.errorMessage.includes("denied locally"), true, `${entry.name}: ${error.errorMessage}`);
    assert.equal(error.errorMessage.includes("No request was sent"), true, entry.name);
    assert.equal(error.errorMessage.includes(`[${entry.code}]`), true, `${entry.name}: ${error.errorMessage}`);
    for (const fragment of entry.includes) assert.equal(error.errorMessage.includes(fragment), true, `${entry.name}: ${error.errorMessage}`);
    assert.equal(result.requests.length, 0, `${entry.name} sent a network request`);
    assert.equal(result.ledger.mode, "local");
    assert.equal(result.ledger.status, "error");
    assert.equal(result.ledger.diagnostic.phase, "local");
    assert.equal(result.ledger.diagnostic.code, entry.code);
    assert.equal(result.ledger.diagnostic.recovery.decision, entry.decision);
    assert.equal(result.ledger.diagnostic.recovery.retryable, false);
    assert.equal(isRetryableAssistantError(error), false, `${entry.name} was classified as retryable`);
  }
  console.log("  local rejections ok");
}

console.log("gateway inference smoke: absent usage is not reported as measured zero");
{
  const harness = createHarness();
  harness.simulator.setInference(() => sse(responsesSse({ text: "Hello", usage: null }), { "x-request-id": "req-no-usage" }));
  const absent = await harness.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(absent.events, "done");
  const message = absent.last.message;
  assert.equal(message.usage.input, 0);
  assert.equal(message.usage.totalTokens, 0);
  assert.notEqual(message.usage.cost.totalFromProvider, true);
  assert.equal(Array.isArray(message.diagnostics), true);
  const diagnostic = message.diagnostics.find((entry) => entry.type === "gateway_usage_absent");
  assert.ok(diagnostic, "missing gateway_usage_absent diagnostic");
  assert.match(diagnostic.details.reason, /placeholder/);
  assert.deepEqual(diagnostic.details.route, { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" });
  assert.equal(absent.ledger.usage.reported, false);
  assert.equal(absent.ledger.usage.totalTokens, undefined);
  assert.equal(absent.ledger.diagnostic, undefined);

  const anthropic = createHarness();
  anthropic.simulator.setInference(() => sse([frames([
    ["message_start", { type: "message_start", message: { id: "msg_no_usage", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [] } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ok" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } }],
    ["message_stop", { type: "message_stop" }],
  ])]));
  const anthropicAbsent = await anthropic.run("route-msg-a", systemContext([user("hi")]));
  assertEventInvariants(anthropicAbsent.events, "done");
  assert.equal(anthropicAbsent.last.message.content[0].text, "Ok");
  assert.equal(anthropicAbsent.last.message.diagnostics.some((entry) => entry.type === "gateway_usage_absent"), true);
  assert.equal(anthropicAbsent.ledger.usage.reported, false);

  const measured = createHarness();
  measured.simulator.setInference(() => sse(responsesSse({ text: "Hello", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } })));
  const present = await measured.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(present.last.message.diagnostics?.some((entry) => entry.type === "gateway_usage_absent") ?? false, false);
  assert.equal(present.ledger.usage.reported, true);
  assert.equal(present.ledger.usage.input, 10);
  assert.equal(present.ledger.usage.output, 5);
  assert.equal(present.ledger.usage.totalTokens, 15);
  console.log("  usage absence ok");
}

console.log("gateway inference smoke: logout and profile switch races");
{
  const harness = createHarness();
  const gate = createGate();
  let producerStarted;
  const startedPromise = new Promise((resolve) => { producerStarted = resolve; });
  harness.simulator.setInference(() => {
    const chunks = responsesSse({ text: "Late answer" });
    return new Response(new ReadableStream({
      async start(controller) {
        for (const chunk of chunks.slice(0, 3)) controller.enqueue(encoder.encode(chunk));
        producerStarted();
        await gate.promise;
        for (const chunk of chunks.slice(3)) {
          try { controller.enqueue(encoder.encode(chunk)); } catch { return; }
        }
        try { controller.close(); } catch { /* aborted */ }
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const events = [];
  const running = (async () => {
    for await (const event of harness.provider.streamSimple(harness.model("route-resp-a"), systemContext([user("hi")]), { apiKey: TOKEN_A, sessionId: "synthetic-session" })) events.push(event);
  })();
  await startedPromise;
  harness.state.active = false;
  harness.state.profile = undefined;
  harness.state.controller.abort();
  gate.release();
  await running;
  assert.equal(events.at(-1).type, "error");
  assert.equal(events.at(-1).reason, "aborted");
  assert.equal(events.at(-1).error.stopReason, "aborted");
  assert.deepEqual(events.at(-1).error.content, []);
  assert.equal(events.filter((event) => event.type === "done").length, 0);
  assert.match(events.at(-1).error.errorMessage, /cancelled/);
  assert.match(events.at(-1).error.errorMessage, /profile changed or logged out/);
  const abortedRecord = harness.ledger.latest();
  assert.equal(abortedRecord.status, "aborted");
  assert.equal(abortedRecord.diagnostic.phase, "cancelled");
  assert.equal(abortedRecord.diagnostic.code, "cancelled");
  assert.equal(isRetryableAssistantError(events.at(-1).error), false);
  assert.equal(harness.simulator.inferenceRequests().length, 1);

  const profileB = { origin: ORIGIN, account: ACCOUNT_B, credential: TOKEN_B };
  const raceHarness = createHarness();
  const raceGate = createGate();
  const raceStarted = new Promise((resolve) => {
    raceHarness.simulator.setInference(() => {
      const chunks = responsesSse({ text: "Should not finalize" });
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(chunks[0]));
          resolve(undefined);
          await raceGate.promise;
          for (const chunk of chunks.slice(1)) {
            try { controller.enqueue(encoder.encode(chunk)); } catch { return; }
          }
          try { controller.close(); } catch { /* aborted */ }
        },
      }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req-race" } });
    });
  });
  const raceEvents = [];
  const raceRun = (async () => {
    for await (const event of raceHarness.provider.streamSimple(raceHarness.model("route-resp-a"), systemContext([user("hi")]), { apiKey: TOKEN_A, sessionId: "synthetic-session" })) raceEvents.push(event);
  })();
  await raceStarted;
  raceHarness.state.profile = profileB;
  raceGate.release();
  await raceRun;
  assert.equal(raceEvents.at(-1).type, "error", "stream from the previous profile finalized after a profile switch");
  assert.equal(raceEvents.at(-1).reason, "aborted");
  assert.equal(raceEvents.at(-1).error.stopReason, "aborted");
  assert.equal(raceEvents.filter((event) => event.type === "done").length, 0);
  assert.equal(raceHarness.ledger.latest().status, "aborted");
  assert.equal(raceHarness.simulator.inferenceRequests()[0].authorization, `Bearer ${TOKEN_A}`);

  const lateHarness = createHarness({ extraAccounts: [{ credential: TOKEN_B, profile: IDENTITY_B, providers: providersAll, routes: routesAll }] });
  const lateGate = createGate();
  let lateStarted;
  const lateStartedPromise = new Promise((resolve) => { lateStarted = resolve; });
  const realFetch = lateHarness.simulator.fetch;
  lateHarness.host.inference.fetchImpl = async (input, init) => {
    lateStarted();
    await lateGate.promise;
    if (String(input).includes("/v1/inference/")) {
      return Response.json({ error: { code: "unauthorized", message: "Synthetic late rejection." } }, { status: 401, headers: { "x-request-id": "req-late-401" } });
    }
    return realFetch(input, init);
  };
  const lateEvents = [];
  const lateRun = (async () => {
    for await (const event of lateHarness.provider.streamSimple(lateHarness.model("route-resp-a"), systemContext([user("hi")]), { apiKey: TOKEN_A, sessionId: "synthetic-session" })) lateEvents.push(event);
  })();
  await lateStartedPromise;
  lateHarness.state.profile = { origin: ORIGIN, account: ACCOUNT_B, credential: TOKEN_B };
  lateGate.release();
  await lateRun;
  assert.equal(lateEvents.at(-1).type, "error");
  assert.match(lateEvents.at(-1).error.errorMessage, /unauthorized/);
  assert.equal(lateHarness.callbacks.unauthorized.length, 0, "late authorization error from an inactive profile ran a side effect");
  assert.equal(lateHarness.callbacks.forbidden.length, 0);
  console.log("  logout and profile switch races ok");
}

console.log("gateway inference smoke: concurrent profiles keep credentials and ledgers separate");
{
  const harness = createHarness({ extraAccounts: [{ credential: TOKEN_B, profile: IDENTITY_B, providers: providersAll, routes: routesAll }] });
  const projection = projectGatewayCatalog(routesAll, { origin: ORIGIN });
  const profileB = { origin: ORIGIN, account: ACCOUNT_B, credential: TOKEN_B };
  const gateA = createGate();
  const gateB = createGate();
  const startedA = new Promise((resolve) => {
    harness.simulator.setInference((call) => {
      const isA = call.authorization === `Bearer ${TOKEN_A}`;
      const chunks = responsesSse({ text: isA ? "answer-a" : "answer-b", id: isA ? "resp_a" : "resp_b" });
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(chunks[0]));
          resolve(undefined);
          await (isA ? gateA.promise : gateB.promise);
          for (const chunk of chunks.slice(1)) {
            try { controller.enqueue(encoder.encode(chunk)); } catch { return; }
          }
          try { controller.close(); } catch { /* aborted */ }
        },
      }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": isA ? "req-a" : "req-b" } });
    });
  });
  const eventsA = [];
  const runA = (async () => {
    for await (const event of harness.provider.streamSimple(harness.model("route-resp-a"), systemContext([user("hi")]), { apiKey: TOKEN_A, sessionId: "synthetic-session" })) eventsA.push(event);
  })();
  await startedA;
  harness.state.controller.abort();
  harness.state.controller = new AbortController();
  harness.state.profile = profileB;
  harness.store.commit({ profile: profileB, revision: "rev-inference-b", fetchedAt: Date.now(), providers: providersAll, routes: routesAll, models: projection.models, excluded: projection.excluded });
  const eventsB = [];
  const runB = (async () => {
    for await (const event of harness.provider.streamSimple(harness.model("route-resp-a"), systemContext([user("bye")]), { apiKey: TOKEN_B, sessionId: "synthetic-session" })) eventsB.push(event);
  })();
  await new Promise((resolve) => setTimeout(resolve, 30));
  gateB.release();
  await runB;
  gateA.release();
  await runA;
  assert.equal(eventsA.at(-1).type, "error");
  assert.equal(eventsA.filter((event) => event.type === "done").length, 0, "profile A stream finalized after logout");
  assertEventInvariants(eventsB, "done");
  assert.equal(eventsB.at(-1).message.content[0].text, "answer-b");
  const requests = harness.simulator.inferenceRequests();
  const requestA = requests.find((call) => call.authorization === `Bearer ${TOKEN_A}`);
  const requestB = requests.find((call) => call.authorization === `Bearer ${TOKEN_B}`);
  assert.ok(requestA && requestB);
  assert.equal(requestA.rawBody.includes(TOKEN_B), false);
  assert.equal(requestB.rawBody.includes(TOKEN_A), false);
  assert.notEqual(requestA.idempotencyKey, requestB.idempotencyKey, "idempotency key was shared across profiles");
  const records = harness.ledger.records();
  const recordA = records.find((record) => record.account === ACCOUNT_A);
  const recordB = records.find((record) => record.account === ACCOUNT_B);
  assert.equal(recordA.status, "aborted");
  assert.equal(recordA.logicalId, "req-a");
  assert.equal(recordB.status, "completed");
  assert.equal(recordB.logicalId, "req-b");
  assert.equal(recordB.route.provider, "openai");
  console.log("  concurrent profiles ok");
}

console.log("gateway inference smoke: per-step idempotency identity and request correlation");
{
  const harness = createHarness();
  let attempts = 0;
  harness.simulator.setInference(() => {
    attempts += 1;
    if (attempts === 1) return Response.json({ error: { code: "unavailable", message: "Synthetic first attempt failed.", retryable: true } }, { status: 503, headers: { "x-request-id": "gw-first" } });
    return sse(responsesSse({ text: `answer-${attempts}` }), { "x-request-id": `gw-logical-${attempts}` });
  });
  const context = systemContext([user("stable step")]);
  const first = await harness.run("route-resp-a", context, { headers: { "X-Request-ID": "caller-req-1" } });
  assert.equal(first.last.type, "error");
  const firstRequest = first.requests[0];
  assert.equal(firstRequest.requestId, "caller-req-1", "caller X-Request-ID was not preserved");
  assert.equal(first.ledger.logicalId, "gw-first");
  const firstStepId = first.ledger.stepId;
  assert.equal(firstStepId, first.ledger.id);
  assert.equal(firstRequest.idempotencyKey, computeGatewayIdempotencyKey(ACCOUNT_A, first.ledger.route, firstStepId, firstRequest.rawBody), "idempotency key is not bound to the step identity");

  const second = await harness.run("route-resp-a", context);
  assertEventInvariants(second.events, "done");
  const secondRequest = second.requests[1];
  assert.notEqual(secondRequest.idempotencyKey, firstRequest.idempotencyKey, "independent steps with identical payload reused the idempotency key");
  assert.notEqual(secondRequest.requestId, firstRequest.requestId, "independent step reused the caller X-Request-ID");
  assert.notEqual(second.ledger.stepId, first.ledger.stepId);
  assert.equal(secondRequest.idempotencyKey, computeGatewayIdempotencyKey(ACCOUNT_A, second.ledger.route, second.ledger.stepId, secondRequest.rawBody));
  assert.equal(second.ledger.logicalId, "gw-logical-2");
  assert.equal(second.ledger.status, "completed");
  assert.deepEqual(second.ledger.route, { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" });
  assert.equal(harness.ledger.get(firstStepId).idempotencyKey, firstRequest.idempotencyKey);
  assert.equal(harness.ledger.findByKey(firstRequest.idempotencyKey)?.stepId, firstStepId);

  const resendFirstStepKey = computeGatewayIdempotencyKey(ACCOUNT_A, first.ledger.route, firstStepId, firstRequest.rawBody);
  assert.equal(resendFirstStepKey, firstRequest.idempotencyKey, "resending the same step did not reuse its idempotency key");
  const otherAccountKey = computeGatewayIdempotencyKey(ACCOUNT_B, first.ledger.route, firstStepId, firstRequest.rawBody);
  assert.notEqual(otherAccountKey, firstRequest.idempotencyKey, "idempotency key reappeared across accounts");
  const otherRouteKey = computeGatewayIdempotencyKey(ACCOUNT_A, { ...first.ledger.route, provider: "anthropic", operation: "messages", routeId: "route-msg-a" }, firstStepId, firstRequest.rawBody);
  assert.notEqual(otherRouteKey, firstRequest.idempotencyKey, "idempotency key reappeared across routes");
  for (const key of [firstRequest.idempotencyKey, secondRequest.idempotencyKey, otherAccountKey, otherRouteKey, resendFirstStepKey]) {
    assert.match(key, /^pi-[a-f0-9]{40}$/);
    assert.equal(key.includes(TOKEN_A), false);
    assert.equal(key.includes(ACCOUNT_A), false);
    assert.equal(key.includes(ACCOUNT_B), false);
  }

  const nextStep = await harness.run("route-resp-a", systemContext([user("stable step"), { role: "assistant", content: [{ type: "text", text: "answer-2" }], api: "openai-responses", provider: "gateway", model: harness.model("route-resp-a").id, timestamp: 3, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" }, user("next step")]));
  assertEventInvariants(nextStep.events, "done");
  const thirdRequest = nextStep.requests.at(-1);
  assert.notEqual(thirdRequest.idempotencyKey, firstRequest.idempotencyKey, "next step reused the previous idempotency key");
  assert.notEqual(thirdRequest.idempotencyKey, secondRequest.idempotencyKey, "next step reused an independent step idempotency key");
  assert.notEqual(thirdRequest.requestId, secondRequest.requestId);
  assert.equal(new Set([firstRequest.idempotencyKey, secondRequest.idempotencyKey, thirdRequest.idempotencyKey]).size, 3);
  assert.equal(harness.simulator.inferenceRequests().length, 3);
  console.log("  per-step idempotency and correlation ok");
}

console.log("gateway inference smoke: prefix, cache, model switch and compaction");
{
  const responses = createHarness();
  const handler = (label) => () => sse(responsesSse({ text: label }), { "x-request-id": `req-${label}` });
  const tools = [toolDef];
  const ctx1 = systemContext([user("first question")], tools);
  responses.simulator.setInference(handler("first answer"));
  const first = await responses.run("route-resp-a", ctx1, { sessionId: "sess-cache-1" });
  assertEventInvariants(first.events, "done");
  const body1 = first.requests.at(-1).body;
  assert.equal(body1.prompt_cache_key, "sess-cache-1");
  assert.equal(body1.tools.length, 1);
  const assistant = { role: "assistant", content: [{ type: "text", text: "first answer" }], api: "openai-responses", provider: "gateway", model: responses.model("route-resp-a").id, timestamp: 3, usage: first.last.message.usage, stopReason: "stop" };
  const ctx2 = systemContext([user("first question"), assistant, user("second question")], tools);
  responses.simulator.setInference(handler("second answer"));
  const second = await responses.run("route-resp-a", ctx2, { sessionId: "sess-cache-1" });
  assertEventInvariants(second.events, "done");
  const body2 = second.requests.at(-1).body;
  assert.equal(body2.prompt_cache_key, "sess-cache-1");
  assert.deepEqual(body2.tools, body1.tools);
  assert.deepEqual(body2.input.slice(0, body1.input.length), body1.input, "continuation did not preserve the request prefix");
  assert.equal(second.requests.at(-1).idempotencyKey === first.requests.at(-1).idempotencyKey, false);
  responses.simulator.setInference(handler("switched model answer"));
  const switched = await responses.run("route-resp-b", ctx2, { sessionId: "sess-cache-1" });
  assertEventInvariants(switched.events, "done");
  const body3 = switched.requests.at(-1).body;
  assert.equal(body3.model, "gpt-6.3-astra-b");
  assert.equal(switched.requests.at(-1).routeId, "route-resp-b");
  assert.deepEqual(body3.input, body2.input, "model switch changed the conversation prefix");
  assert.equal(body3.prompt_cache_key, "sess-cache-1");
  assert.notEqual(switched.requests.at(-1).idempotencyKey, second.requests.at(-1).idempotencyKey);
  const compacted = systemContext([user("Compacted summary of earlier turns.")], tools);
  responses.simulator.setInference(handler("compacted answer"));
  const compactedRun = await responses.run("route-resp-a", compacted, { sessionId: "sess-cache-1" });
  assertEventInvariants(compactedRun.events, "done");
  const body4 = compactedRun.requests.at(-1).body;
  assert.equal(JSON.stringify(body4).includes("first question"), false, "compaction resent superseded turns");
  assert.equal(body4.input.length, 2);
  assert.equal(body4.input[1].content[0].text, "Compacted summary of earlier turns.");
  assert.equal(body4.prompt_cache_key, "sess-cache-1");
  assert.equal(body4.model, "gpt-6.3-astra");

  const anthropic = createHarness();
  anthropic.simulator.setInference(() => sse([frames([
    ["message_start", { type: "message_start", message: { id: "msg_cache", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 4, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cached" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }],
  ])], { "x-request-id": "req-cache" }));
  const anthropicFirst = await anthropic.run("route-msg-a", ctx1, { sessionId: "sess-cache-1" });
  assertEventInvariants(anthropicFirst.events, "done");
  const anthropicBody1 = anthropicFirst.requests.at(-1).body;
  assert.equal(JSON.stringify(anthropicBody1.system).includes("\"cache_control\""), true, "Anthropic system cache marker is missing");
  assert.equal(JSON.stringify(anthropicBody1.tools).includes("\"cache_control\""), true, "Anthropic tool cache marker is missing");
  const anthropicAssistant = { ...assistant, api: "anthropic-messages", model: anthropic.model("route-msg-a").id };
  const anthropicSecond = await anthropic.run("route-msg-a", systemContext([user("first question"), anthropicAssistant, user("second question")], tools), { sessionId: "sess-cache-1" });
  assertEventInvariants(anthropicSecond.events, "done");
  const anthropicBody2 = anthropicSecond.requests.at(-1).body;
  assert.deepEqual(anthropicBody2.system, anthropicBody1.system);
  assert.deepEqual(anthropicBody2.tools, anthropicBody1.tools);
  const stripCache = (value) => JSON.parse(JSON.stringify(value, (key, entry) => key === "cache_control" ? undefined : entry));
  const normalizeMessages = (messages) => stripCache(messages).map((message) => ({
    ...message,
    content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
  }));
  assert.deepEqual(normalizeMessages(anthropicBody2.messages.slice(0, anthropicBody1.messages.length)), normalizeMessages(anthropicBody1.messages), "Anthropic continuation changed the message prefix");
  assert.equal(JSON.stringify(anthropicBody2.messages).includes("cache_control"), true, "Anthropic continuation lost cache markers");
  const anthropicCompacted = await anthropic.run("route-msg-a", compacted, { sessionId: "sess-cache-1" });
  assertEventInvariants(anthropicCompacted.events, "done");
  const anthropicBody3 = anthropicCompacted.requests.at(-1).body;
  assert.equal(JSON.stringify(anthropicBody3).includes("first question"), false);
  assert.deepEqual(anthropicBody3.system, anthropicBody1.system);
  assert.equal(JSON.stringify(anthropicBody3.system).includes("cache_control"), true);
  for (const body of [anthropicBody1, anthropicBody2, anthropicBody3]) {
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(TOKEN_A), false);
    assert.equal(serialized.includes(ACCOUNT_A), false);
    assert.equal(serialized.includes("ana@example.invalid"), false);
    assert.equal(serialized.includes("synthetic-user"), false);
  }
  console.log("  prefix, cache, model switch and compaction ok");
}

console.log("gateway inference smoke: stream limits, cancellation and producer cleanup");
{
  const eventLarge = createHarness({ limits: { maxEventBytes: 400 } });
  eventLarge.simulator.setInference(() => sse(responsesSse({ text: "x".repeat(600) })));
  const large = await eventLarge.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(large.events, "error");
  assert.equal(large.last.error.errorMessage.includes("event_too_large"), true);
  assert.equal(large.last.error.errorMessage.includes("maximum of 400 bytes"), true);
  assert.deepEqual(large.last.error.content, []);
  assert.equal(isRetryableAssistantError(large.last.error), false);
  assert.equal(large.ledger.diagnostic.code, "event_too_large");
  assert.equal(large.ledger.diagnostic.phase, "stream");
  assert.equal(large.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(large.requests.length, 1);

  const responseLarge = createHarness({ limits: { maxResponseBytes: 500 } });
  responseLarge.simulator.setInference(() => streamingResponse([
    encoder.encode(frames([["", { type: "response.created", response: { id: "r1" } }]])),
    encoder.encode(frames([["", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [] } }]])),
    encoder.encode(frames([["", { type: "response.output_text.delta", output_index: 0, delta: "a".repeat(120) }]])),
    encoder.encode(frames([["", { type: "response.output_text.delta", output_index: 0, delta: "b".repeat(120) }]])),
    encoder.encode(frames([["", { type: "response.output_text.delta", output_index: 0, delta: "c".repeat(120) }]])),
  ], { "x-request-id": "req-large" }));
  const responseOverflow = await responseLarge.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(responseOverflow.events, "error");
  assert.equal(responseOverflow.last.error.errorMessage.includes("response_too_large"), true);
  assert.equal(responseOverflow.ledger.diagnostic.code, "response_too_large");
  assert.deepEqual(responseOverflow.last.error.content, []);

  const tooMany = createHarness({ limits: { maxEvents: 3 } });
  tooMany.simulator.setInference(() => sse(responsesSse({ text: "counted" })));
  const counted = await tooMany.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(counted.events, "error");
  assert.equal(counted.last.error.errorMessage.includes("event_count_exceeded"), true);
  assert.equal(counted.ledger.diagnostic.code, "event_count_exceeded");

  const abortHarness = createHarness();
  const gate = createGate();
  let cancelled = false;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  abortHarness.simulator.setInference(() => {
    const chunks = responsesSse({ text: "streaming" });
    return new Response(new ReadableStream({
      async start(controller) {
        for (const chunk of chunks.slice(0, 3)) controller.enqueue(encoder.encode(chunk));
        started();
        await gate.promise;
        try { controller.enqueue(encoder.encode(chunks[3])); controller.close(); } catch { /* aborted */ }
      },
      cancel() { cancelled = true; },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const abortController = new AbortController();
  const abortEvents = [];
  const abortRun = (async () => {
    for await (const event of abortHarness.provider.streamSimple(abortHarness.model("route-resp-a"), systemContext([user("hi")]), { apiKey: TOKEN_A, sessionId: "synthetic-session", signal: abortController.signal })) {
      abortEvents.push(event);
      if (event.type === "text_delta") abortController.abort();
    }
  })();
  await startedPromise;
  await abortRun;
  assert.equal(abortEvents.at(-1).type, "error");
  assert.equal(abortEvents.at(-1).reason, "aborted");
  assert.equal(abortEvents.at(-1).error.stopReason, "aborted");
  assert.deepEqual(abortEvents.at(-1).error.content, []);
  assert.match(abortEvents.at(-1).error.errorMessage, /cancelled by the caller/);
  assert.equal(abortEvents.filter((event) => event.type === "done").length, 0);
  assert.equal(abortHarness.ledger.latest().status, "aborted");
  assert.equal(abortHarness.ledger.latest().diagnostic.code, "cancelled");
  assert.equal(cancelled, true, "aborting did not cancel the upstream response stream");
  assert.equal(abortHarness.simulator.inferenceRequests().length, 1);

  const preAborted = createHarness();
  preAborted.simulator.setInference(() => sse(responsesSse({ text: "never" })));
  const pre = new AbortController();
  pre.abort();
  const preResult = await preAborted.run("route-resp-a", systemContext([user("hi")]), { signal: pre.signal });
  assert.equal(preResult.events.length, 1);
  assert.equal(preResult.last.type, "error");
  assert.equal(preResult.last.reason, "aborted");
  assert.equal(preResult.last.error.stopReason, "aborted");
  assert.match(preResult.last.error.errorMessage, /cancelled/);
  assert.equal(preResult.requests.length, 0, "a pre-aborted request reached the origin");
  assert.equal(preAborted.ledger.latest().status, "aborted");
  console.log("  limits, cancellation and producer cleanup ok");
}

console.log("gateway inference smoke: SSE monitor backpressure and cancellation");
{
  const totalFrames = 12;
  let produced = 0;
  let cancelled = false;
  const upstream = new ReadableStream({
    pull(controller) {
      if (produced >= totalFrames) {
        controller.close();
        return;
      }
      produced += 1;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: `c${produced}` })}\n\n`));
    },
    cancel() { cancelled = true; },
  });
  const trace = createStreamTrace();
  const limits = { maxEventBytes: 10000, maxResponseBytes: 100000, maxErrorBodyBytes: 1000, maxEvents: 1000 };
  const monitored = monitorGatewayStream(upstream, { api: "openai-responses", limits, trace });
  const reader = monitored.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(produced <= 3, true, `monitor pulled ${produced} upstream chunks before the consumer asked for more`);
  const decoder = new TextDecoder();
  let text = decoder.decode(first.value);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  assert.equal(produced, totalFrames);
  assert.equal(trace.eventCount, totalFrames);
  assert.equal(text.trim().split("\n\n").length, totalFrames);
  let cancelledSecond = false;
  const cancellable = new ReadableStream({
    pull(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "x" })}\n\n`));
    },
    cancel() { cancelledSecond = true; },
  });
  const monitoredSecond = monitorGatewayStream(cancellable, { api: "openai-responses", limits, trace: createStreamTrace() });
  const readerSecond = monitoredSecond.getReader();
  await readerSecond.read();
  await readerSecond.cancel();
  assert.equal(cancelledSecond, true, "cancelling the monitor did not cancel the upstream stream");
  assert.equal(cancelled, false);
}
console.log("gateway inference smoke: central error constructor neutralizes every retryable pattern");
{
  const hostile = "internal error internal_error overloaded server_busy servers are currently busy currently experiencing high demand model is at capacity rate limit rate_limit rate_limited too many requests 429 500 502 503 504 520 524 service is temporarily unavailable service unavailable server error server_error provider returned error provider returned an error exceeded request buffer limit while retrying upstream unable to forward upstream upstream request failed upstream_stream_read_error stream was interrupted http/2 stream failed network error connection error connection refused connection lost other side closed fetch failed getaddrinfo ENOTFOUND EAI_AGAIN upstream connect reset before headers socket hang up socket connection was closed timed out timeout terminated websocket closed websocket error ended without stream ended before message_stop stream ended before a terminal response event http2 request did not get a response stream disconnected before completion pending stream has been canceled retry delay you can retry your request try your request again please retry your request ResourceExhausted subscription_sharing_usage_unavailable subscription_sharing_user_unavailable";
  for (const ambiguous of [false, true]) {
    const message = finalizeGatewayErrorMessage(`Gateway failure: ${hostile} [internal_error].`, { ambiguous });
    assertNonRetryableMessage(message, `hostile finalize ambiguous=${ambiguous}`);
    for (const token of ["internal error", "internal_error", "overloaded", "rate limit", "rate_limit", "429", "500", "503", "timeout", "timed out", "connection refused", "connection error", "fetch failed", "terminated", "getaddrinfo", "ENOTFOUND", "EAI_AGAIN", "socket hang up", "ResourceExhausted", "stream ended before", "ended without", "retry delay", "try your request again"]) {
      assert.equal(message.toLowerCase().includes(token.toLowerCase()), false, `sanitized message still contains ${token}: ${message}`);
    }
    if (ambiguous) assert.equal(message.includes("Billing may already be recorded"), true);
    else assert.equal(message.includes("billing and quota are unchanged"), true);
  }
  const once = finalizeGatewayErrorMessage(`Gateway failure: ${hostile} [internal_error].`, { ambiguous: true });
  assert.equal(finalizeGatewayErrorMessage(once, { ambiguous: true }), once, "central constructor is not idempotent");
  const singleTokens = ["internal error", "overloaded", "rate limit", "too many requests", "429", "503", "service unavailable", "server error", "provider returned error", "unable to forward upstream", "upstream_stream_read_error", "stream was interrupted", "http/2 stream failed", "network error", "connection refused", "fetch failed", "getaddrinfo", "ENOTFOUND", "EAI_AGAIN", "socket hang up", "timed out", "timeout", "terminated", "websocket closed", "ended without", "stream ended before message_stop", "stream ended before a terminal response event", "retry delay", "try your request again", "ResourceExhausted"];
  for (const token of singleTokens) {
    const result = sanitizeGatewayErrorText(token);
    for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) assert.equal(pattern.test(result), false, `sanitize left pattern ${pattern} from ${token}: ${result}`);
    assert.equal(result.trim().length > 0, true, `sanitize erased ${token}`);
  }
  console.log("  central error constructor ok");
}

console.log("gateway inference smoke: every error family and code is non-retryable");
{
  const hostile = "internal error overloaded rate limit 429 timeout connection refused fetch failed terminated";
  const context = {
    requestId: "req-sweep", logicalId: "logical-sweep", cursor: "cursor-sweep", idempotencyKey: "pi-sweep",
    route: { provider: "openai", operation: "responses", routeId: "route-sweep", model: "m" },
    usage: { reported: false },
  };
  const httpCodes = ["configuration", "authentication", "redirect", "timeout", "cancelled", "network", "invalid_contract", "unauthorized", "forbidden", "not_found", "idempotency_conflict", "stale_revision", "invalid_request", "rate_limited", "budget_exhausted", "unavailable", "http_error"];
  for (const code of httpCodes) {
    const status = code === "rate_limited" || code === "budget_exhausted" ? 429
      : code === "unavailable" ? 503
        : code === "unauthorized" ? 401
          : code === "forbidden" ? 403
            : code === "invalid_request" ? 422
              : code === "not_found" ? 404
                : code === "idempotency_conflict" ? 409
                  : code === "stale_revision" ? 412
                    : code === "timeout" || code === "network" ? undefined : 500;
    const error = new GatewayError(`synthetic ${hostile}`, {
      code, status, nativeMessage: `native ${hostile}`, nativeCode: "internal_error", bindingRule: "connection.week", retryAfter: "1",
    });
    const description = describeGatewayHttpError(error, context);
    assertNonRetryableMessage(description.message, `http:${code}`);
    assert.equal(description.diagnostic.code, code);
    assert.equal(description.diagnostic.retryable, false);
    assert.equal(description.diagnostic.recovery.retryable, false);
    assert.equal(description.diagnostic.recovery.automatic, false);
    assert.equal(description.diagnostic.nativeMessage.includes("native internal error"), true, `http:${code} lost cause in diagnostics`);
  }
  for (const code of ["stream_error", "incomplete_response", "event_too_large", "response_too_large", "event_count_exceeded", "invalid_json", "invalid_response", "internal_error"]) {
    const description = describeGatewayStreamFailure({
      code, detail: `detail ${hostile}`, phase: code === "incomplete_response" ? "incomplete" : "stream", status: 200,
      nativeCode: "internal_error", nativeMessage: `native ${hostile}`, context,
    });
    assertNonRetryableMessage(description.message, `stream:${code}`);
    assert.equal(description.diagnostic.retryable, false);
    assert.equal(description.diagnostic.recovery.decision, "inspect-by-idempotency-key");
    assert.equal(description.diagnostic.recovery.automatic, false);
    assert.equal(description.diagnostic.nativeMessage.includes("native internal error"), true);
  }
  for (const cause of ["profile", "user", "other"]) {
    for (const phase of ["pre-stream", "stream"]) {
      const description = describeGatewayCancellation(cause, phase, context);
      assertNonRetryableMessage(description.message, `cancel:${cause}:${phase}`);
      assert.equal(description.diagnostic.recovery.automatic, false);
    }
  }
  for (const code of ["unsupported_operation", "authentication", "configuration", "stale_route", "profile_inactive", "invalid_request", "internal_error"]) {
    const description = describeGatewayLocalDenial(code, `reason ${hostile}`, context, "none");
    assertNonRetryableMessage(description.message, `local:${code}`);
    assert.equal(description.diagnostic.phase, "local");
    assert.equal(description.diagnostic.recovery.automatic, false);
  }
  for (const requestSent of [false, true]) {
    const description = describeGatewayUnexpectedFailure(context, { requestSent, innerMessage: `inner ${hostile}` });
    assertNonRetryableMessage(description.message, `unexpected:${requestSent}`);
    assert.equal(description.diagnostic.code, requestSent ? "internal_error" : "request_error");
    assert.equal(description.diagnostic.phase, requestSent ? "stream" : "pre-stream");
    assert.equal(description.diagnostic.ambiguous, requestSent);
    assert.equal(description.diagnostic.recovery.decision, requestSent ? "inspect-by-idempotency-key" : "no-retry");
    assert.equal(description.diagnostic.recovery.automatic, false);
    assert.equal(description.message.includes("internal_error"), false, "internal_error code leaked into the message");
    assert.equal(description.message.includes("internal failure"), true);
  }
  console.log("  all error families and codes are non-retryable ok");
}

console.log("gateway inference smoke: injected unexpected failures are non-retryable");
{
  const hostile = "unexpected internal error overloaded rate limit 429 500 timeout connection refused fetch failed terminated";
  const before = createHarness();
  before.simulator.setInference(() => sse(responsesSse({ text: "never" })));
  const beforeResult = await before.run("route-resp-a", systemContext([user("hi")]), { onPayload: () => { throw new Error(hostile); } });
  assert.equal(beforeResult.events.length, 1);
  assert.equal(beforeResult.last.type, "error");
  assertNonRetryableMessage(beforeResult.last.error.errorMessage, "unexpected before send");
  assert.equal(beforeResult.requests.length, 0);
  assert.equal(beforeResult.ledger.diagnostic.phase, "pre-stream");
  assert.equal(beforeResult.ledger.diagnostic.code, "request_error");
  assert.equal(beforeResult.ledger.diagnostic.recovery.decision, "no-retry");
  assert.equal(beforeResult.ledger.diagnostic.recovery.automatic, false);
  assert.equal(beforeResult.ledger.diagnostic.nativeMessage.includes("unexpected internal error"), true);

  const outerBefore = createHarness();
  outerBefore.simulator.setInference(() => sse(responsesSse({ text: "never" })));
  outerBefore.host.inference.signal = () => { throw new Error(hostile); };
  const outerResult = await outerBefore.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(outerResult.events.length, 1);
  assertNonRetryableMessage(outerResult.last.error.errorMessage, "outer catch before attempt");
  assert.equal(outerResult.requests.length, 0);
  assert.equal(outerResult.ledger.mode, "local");
  assert.equal(outerResult.ledger.status, "error");
  assert.equal(outerResult.ledger.diagnostic.code, "internal_error");
  assert.equal(outerResult.last.error.errorMessage.includes("internal_error"), false);
  assert.equal(outerResult.last.error.errorMessage.includes("internal failure"), true);

  let fetchCalls = 0;
  const afterSend = createHarness({ fetchImpl: async () => { fetchCalls += 1; return { get status() { throw new Error(hostile); } }; } });
  const afterResult = await afterSend.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(fetchCalls, 1);
  assert.equal(afterResult.events.length, 1);
  assert.equal(afterResult.last.type, "error");
  assertNonRetryableMessage(afterResult.last.error.errorMessage, "unexpected after send");
  assert.equal(afterResult.ledger.diagnostic.phase, "stream");
  assert.equal(afterResult.ledger.diagnostic.code, "internal_error");
  assert.equal(afterResult.ledger.diagnostic.ambiguous, true);
  assert.equal(afterResult.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(afterResult.ledger.diagnostic.recovery.automatic, false);
  assert.equal(afterResult.last.error.errorMessage.includes("Billing may already be recorded"), true);

  const duringStream = createHarness();
  duringStream.simulator.setInference(() => {
    let first = true;
    return new Response(new ReadableStream({
      pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(encoder.encode(frames([["", { type: "response.created", response: { id: "r1" } }]])));
          return;
        }
        controller.error(new Error(hostile));
      },
    }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req-stream-unexpected" } });
  });
  const streamResult = await duringStream.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(streamResult.events, "error");
  assertNonRetryableMessage(streamResult.last.error.errorMessage, "unexpected during stream");
  assert.equal(streamResult.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(streamResult.ledger.diagnostic.recovery.automatic, false);
  assert.equal(streamResult.requests.length, 1);

  const eventHook = createHarness();
  eventHook.simulator.setInference(() => sse(responsesSse({ text: "event hook" })));
  const eventResult = await eventHook.run("route-resp-a", systemContext([user("hi")]), { onProviderStreamEvent: () => { throw new Error(hostile); } });
  assertEventInvariants(eventResult.events, "error");
  assertNonRetryableMessage(eventResult.last.error.errorMessage, "unexpected event construction");
  assert.equal(eventResult.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");

  const parseFail = createHarness();
  parseFail.simulator.setInference(() => new Response("not json internal error 500 timeout", { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-parse-unexpected" } }));
  const parseResult = await parseFail.run("route-resp-a", systemContext([user("hi")]));
  assert.equal(parseResult.events.length, 1);
  assert.equal(parseResult.last.type, "error");
  assertNonRetryableMessage(parseResult.last.error.errorMessage, "unexpected parse");
  assert.equal(parseResult.ledger.diagnostic.code, "invalid_json");
  assert.equal(parseResult.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(parseResult.ledger.diagnostic.recovery.automatic, false);

  const protocolFail = createHarness();
  protocolFail.simulator.setInference(() => Response.json({ error: { code: "internal_error", message: hostile } }, { status: 200, headers: { "x-request-id": "req-proto-unexpected" } }));
  const protocolResult = await protocolFail.run("route-resp-a", systemContext([user("hi")]));
  assertEventInvariants(protocolResult.events, "error");
  assertNonRetryableMessage(protocolResult.last.error.errorMessage, "unexpected protocol object");
  assert.equal(protocolResult.ledger.diagnostic.nativeCode, "internal_error");
  assert.equal(protocolResult.ledger.diagnostic.nativeMessage, hostile);
  assert.equal(protocolResult.ledger.diagnostic.recovery.decision, "inspect-by-idempotency-key");
  console.log("  injected unexpected failures non-retryable ok");
}

console.log("gateway inference smoke: PASS");
