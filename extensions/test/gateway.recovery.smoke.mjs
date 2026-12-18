import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { establishIsolation } from "./lib/isolated-test.mjs";
import { createSdkJiti, resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const retryModule = await import(pathToFileURL(path.join(resolvePiSdkRoot(import.meta.url), "node_modules/@earendil-works/pi-ai/dist/utils/retry.js")).href);
const isRetryableAssistantError = retryModule.isRetryableAssistantError;
const jiti = await createSdkJiti(import.meta.url);
const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
const { GatewayCatalogStore, projectGatewayCatalog } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
const { createGatewayInferenceLedger } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference.ts"));
const { GATEWAY_RETRYABLE_TEXT_PATTERNS } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GatewayClient } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const {
  GatewayRecoveryController,
  restorePendingRecovery,
  gatewayRecoveryCredentialRef,
  liveResumeAfter,
  recoveryBranchToolCalls,
  recoveryEventsToolCalls,
  overlappingToolCalls,
  cancelRecoveryJob,
  recoveryStageLabel,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/recovery.ts"));
const {
  acquireRecoveryClaim,
  gatewayRecoveryClaimKey,
  readRecoveryClaim,
  releaseRecoveryClaim,
  settleRecoveryClaim,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/recovery-claim.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const TOKEN_A = "synthetic-recovery-token-a";
const TOKEN_B = "synthetic-recovery-token-b";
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
const routes = [
  route({ route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", name: "GPT Astra", operation: "responses" }),
];
const providers = [{ id: "openai", health: "healthy", operations: ["responses"] }];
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
function frames(entries) {
  return entries.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
}
function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } });
}
function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
function responseFrames({ id = "resp_live", text = "Olá mundo" } = {}) {
  const half = Math.ceil(text.length / 2);
  return [
    [1, { type: "response.created", response: { id } }],
    [2, { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_live", role: "assistant", content: [] } }],
    [3, { type: "response.output_text.delta", output_index: 0, delta: text.slice(0, half) }],
    [4, { type: "response.output_text.delta", output_index: 0, delta: text.slice(half) }],
    [5, { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_live", role: "assistant", content: [{ type: "output_text", text }] } }],
    [6, { type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }],
  ];
}
function frameTexts(entries) {
  return entries.map(([sequence, data]) => frames([["", { sequence_number: sequence, ...data }]]));
}
function recoveryEvents(entries) {
  return entries.map(([sequence, data], index) => {
    const item = data?.item;
    const toolCallIds = item && item.type === "function_call" && typeof item.call_id === "string" ? [item.call_id] : [];
    return {
      sequence,
      eventId: `resp_live:${sequence}`,
      eventType: data.type,
      cursor: String(sequence),
      toolCallIds,
      confirmed: true,
      frame: frameTexts(entries)[index],
    };
  });
}
function assertEventInvariants(events, expectTerminal = "done") {
  assert.equal(events[0]?.type, "start", "stream did not start with start");
  const terminals = events.filter((event) => event.type === "done" || event.type === "error");
  assert.equal(terminals.length, 1, "stream must emit exactly one done or error");
  assert.equal(events.at(-1), terminals[0], "terminal event must be last");
  assert.equal(terminals[0].type, expectTerminal);
}
function assertNonRetryableMessage(errorMessage, label) {
  assert.equal(typeof errorMessage, "string", `${label}: missing error message`);
  for (const pattern of GATEWAY_RETRYABLE_TEXT_PATTERNS) {
    assert.equal(pattern.test(errorMessage), false, `${label}: message still contains retryable pattern ${pattern}: ${errorMessage}`);
  }
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage }), false, `${label}: PI classifier accepted retry`);
  assert.equal(/billing/i.test(errorMessage), true, `${label}: missing non-retryable billing marker`);
  assert.equal(/no automatic retry/i.test(errorMessage), true, `${label}: missing no automatic retry marker`);
}

function createHarness(options = {}) {
  const simulator = createGatewaySimulator({
    accounts: [
      { credential: TOKEN_A, profile: IDENTITY_A, providers, routes },
      ...(options.extraAccounts ? [{ credential: TOKEN_B, profile: IDENTITY_B, providers, routes }] : []),
    ],
  });
  const profile = { origin: ORIGIN, account: ACCOUNT_A, credential: TOKEN_A };
  const store = new GatewayCatalogStore();
  const projection = projectGatewayCatalog(routes, { origin: ORIGIN });
  store.commit({ profile, revision: "rev-recovery-1", fetchedAt: Date.now(), providers, routes, models: projection.models, excluded: projection.excluded });
  const ledger = createGatewayInferenceLedger();
  const state = { active: true, profile, controller: new AbortController(), sessionId: "synthetic-recovery-session", leafId: "leaf-1" };
  const entries = [];
  const statuses = [];
  const notices = [];
  const recoveryFetch = options.recoveryFetch ? options.recoveryFetch(simulator.fetch) : simulator.fetch;
  const client = new GatewayClient({ baseUrl: ORIGIN, credentials: { resolve: async () => TOKEN_A }, fetchImpl: recoveryFetch });
  const clientB = new GatewayClient({ baseUrl: ORIGIN, credentials: { resolve: async () => TOKEN_B }, fetchImpl: recoveryFetch });
  const claimDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-claims-"));
  const recovery = new GatewayRecoveryController({
    clientFor: (candidate) => (candidate.credential === TOKEN_B ? clientB : client),
    isProfileActive: (candidate) => state.active && !!state.profile && state.profile.account === candidate.account
      && state.profile.credential === candidate.credential && state.profile.origin === candidate.origin,
    appendEntry: (checkpoint) => { entries.push(structuredClone(checkpoint)); },
    session: () => ({ sessionId: state.sessionId, leafId: state.leafId }),
    claimDirectory: () => claimDir,
    ...(options.refreshBranch ? { refreshBranch: options.refreshBranch } : {}),
    timing: { pollIntervalMs: 5, waitTimeoutMs: 3_000, ...(options.timing ?? {}) },
    status: (text) => { statuses.push(text); },
    notify: (message, type) => { notices.push({ message, type }); },
  });
  const host = {
    catalog: store,
    async activeProfile() { return state.profile; },
    isProfileActive(candidate) { return state.active && !!state.profile && state.profile.account === candidate.account && state.profile.credential === candidate.credential; },
    clientFor() { return client; },
    async onUnauthorized() {},
    async onForbidden() {},
    inference: {
      ledger,
      recovery,
      fetchImpl: options.fetchImpl ?? simulator.fetch,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    },
  };
  const provider = createGatewayProvider(host);
  const model = () => store.models()[0];
  const run = async (context, requestOptions = {}) => {
    const events = [];
    const stream = provider.streamSimple(model(), context, {
      apiKey: state.profile?.credential ?? TOKEN_A, sessionId: state.sessionId, ...requestOptions,
    });
    for await (const event of stream) events.push(event);
    return { events, last: events.at(-1), ledger: ledger.latest() };
  };
  return { simulator, profile, store, ledger, state, entries, statuses, notices, recovery, provider, model, run, client, clientB, host, claimDir };
}

console.log("gateway recovery smoke: checkpoint lineage validation");
{
  const checkpoint = {
    version: 1, stepId: "step-1", idempotencyKey: `pi-${"a".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: "session-a", branchLeafId: "msg-user", state: "pending", updatedAt: 1,
  };
  const entry = { type: "custom", customType: "gateway-recovery", data: checkpoint };
  const profileA = { origin: ORIGIN, account: ACCOUNT_A, credential: TOKEN_A };
  const branch = [{ id: "msg-user", type: "message" }, entry];
  const restored = restorePendingRecovery({ branch, profile: profileA, sessionId: "session-a" });
  assert.equal(restored.checkpoint?.stepId, "step-1");
  assert.equal(JSON.stringify(checkpoint).includes(TOKEN_A), false, "checkpoint leaked the device credential");
  assert.equal(JSON.stringify(checkpoint).includes("ana@example.invalid"), false, "checkpoint leaked the identity");
  assert.equal(restorePendingRecovery({ branch, profile: { origin: ORIGIN, account: ACCOUNT_B, credential: TOKEN_A }, sessionId: "session-a" }).reason, "identity");
  assert.equal(restorePendingRecovery({ branch, profile: { origin: ORIGIN, account: ACCOUNT_A, credential: TOKEN_B }, sessionId: "session-a" }).reason, "credential");
  assert.equal(restorePendingRecovery({ branch: [{ id: "msg-other", type: "message" }], profile: profileA, sessionId: "session-a" }).reason, "none");
  assert.equal(restorePendingRecovery({ branch: [entry], profile: profileA, sessionId: "session-a" }).reason, "branch");
  assert.equal(restorePendingRecovery({ branch, profile: profileA, sessionId: "session-b" }).reason, "session");
  const completed = { ...checkpoint, state: "completed" };
  assert.equal(restorePendingRecovery({ branch: [completedEntry()], profile: profileA, sessionId: "session-a" }).reason, "none");
  function completedEntry() { return { type: "custom", customType: "gateway-recovery", data: completed }; }
  const invalid = restorePendingRecovery({ branch: [{ type: "custom", customType: "gateway-recovery", data: { ...checkpoint, account: "not-a-hash" } }], profile: profileA, sessionId: "session-a" });
  assert.equal(invalid.reason, "none");
  const derived = gatewayRecoveryCredentialRef(TOKEN_A);
  assert.match(derived, /^[a-f0-9]{32}$/);
  assert.notEqual(derived, gatewayRecoveryCredentialRef(TOKEN_B));
  assert.equal(derived.includes(TOKEN_A), false);
  console.log("  checkpoint lineage validation ok");
}

console.log("gateway recovery smoke: tool overlap and cursor selection");
{
  const events = [
    { sequence: 1, eventId: "e1", eventType: "response.created", cursor: "1", toolCallIds: [], confirmed: true },
    { sequence: 2, eventId: "e2", eventType: "response.output_item.done", cursor: "2", toolCallIds: ["call_1", "fc_1"], confirmed: true },
    { sequence: 3, eventId: "e3", eventType: "response.completed", cursor: "3", toolCallIds: [], confirmed: true },
  ];
  assert.equal(liveResumeAfter({ cursor: "2", deliveredEvents: 2 }, events), 2);
  assert.equal(liveResumeAfter({ cursor: "unknown", deliveredEvents: 2 }, events), 2);
  assert.equal(liveResumeAfter({ deliveredEvents: 4 }, events), 3);
  assert.equal(liveResumeAfter({ deliveredEvents: 0 }, events), 0);
  const branch = [
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "x" }, { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: {} }] } },
  ];
  const persisted = recoveryBranchToolCalls(branch);
  assert.equal(persisted.has("call_1"), true);
  assert.equal(persisted.has("fc_1"), true);
  const eventCalls = recoveryEventsToolCalls(events, 1);
  assert.deepEqual(overlappingToolCalls(eventCalls, persisted).sort(), ["call_1", "fc_1"]);
  assert.deepEqual(overlappingToolCalls(recoveryEventsToolCalls(events, 2), persisted), []);
  const toolResultBranch = [{ type: "message", message: { role: "toolResult", toolCallId: "call_9|fc_9", content: [] } }];
  assert.equal(recoveryBranchToolCalls(toolResultBranch).has("call_9"), true);
  assert.equal(recoveryStageLabel(1, 3), "Retomando 1/3");
  assert.equal(recoveryStageLabel(3, 3), "Retomando 3/3");
  assert.equal(recoveryStageLabel(9, 3), "Retomando 3/3");
  console.log("  tool overlap and cursor selection ok");
}

console.log("gateway recovery smoke: live stream loss resumes from the delivered cursor");
{
  const harness = createHarness();
  const all = responseFrames({ id: "resp_live", text: "Olá mundo" });
  const texts = frameTexts(all);
  harness.simulator.setInference((call) => {
    harness.simulator.recovery.put({
      id: "req-live-1",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 2, maxRetries: 3, resumeSupported: true },
        { status: "uncertain", retry: 2, maxRetries: 3, resumeSupported: true },
      ],
      events: recoveryEvents(all),
    });
    return sseResponse(texts[0] + texts[1] + texts[2], { "x-request-id": "req-live-1" });
  });
  const result = await harness.run(systemContext([user("live stream loss")]));
  assertEventInvariants(result.events, "done");
  const text = result.last.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  assert.equal(text, "Olá mundo", "resumed stream duplicated or dropped a segment");
  const deltas = result.events.filter((event) => event.type === "text_delta").map((event) => event.delta).join("");
  assert.equal(deltas, "Olá mundo", "streamed deltas repeated a segment");
  assert.equal(result.last.message.usage.input, 10);
  assert.equal(result.last.message.usage.output, 5);
  assert.equal(harness.simulator.inferenceRequests().length, 1, "live recovery issued a second generation POST");
  assert.equal(harness.statuses.includes("Retomando 1/3"), true);
  assert.equal(harness.statuses.includes("Retomando 2/3"), true);
  assert.equal(harness.statuses.includes(undefined), true, "recovery stage status was not cleared");
  const calls = harness.simulator.recovery.calls();
  assert.equal(calls.some((call) => call.method === "GET" && call.path === "/v1/requests/req-live-1"), true);
  assert.equal(calls.some((call) => call.method === "GET" && call.path === "/v1/jobs/req-live-1"), true);
  const resumeCall = calls.find((call) => call.method === "GET" && call.path.startsWith("/v1/jobs/req-live-1/events"));
  assert.ok(resumeCall, "live recovery did not resume the job events");
  assert.equal(resumeCall.path, "/v1/jobs/req-live-1/events?after=3", "live recovery did not resume after the delivered cursor");
  assert.equal(harness.entries[0].state, "pending");
  assert.equal(harness.entries[0].idempotencyKey, harness.simulator.inferenceRequests()[0].idempotencyKey);
  assert.equal(harness.entries[0].logicalId, undefined, "checkpoint recorded the logical ID before the response headers");
  assert.equal(harness.entries.some((entry) => entry.logicalId === "req-live-1" && entry.state === "pending"), true);
  harness.recovery.completeStep(harness.ledger.latest().stepId);
  assert.equal(harness.entries.at(-1).state, "completed");
  assert.equal(harness.recovery.pendingForStep(harness.ledger.latest().stepId), undefined);
  assert.equal(JSON.stringify(harness.entries).includes(TOKEN_A), false, "persisted checkpoint leaked the credential");
  assert.equal(harness.ledger.latest().status, "completed");
  console.log("  live stream loss resumes from the delivered cursor ok");
}

console.log("gateway recovery smoke: pre-headers loss recovers by Idempotency-Key");
{
  const harness = createHarness({ timeoutMs: 40 });
  const all = responseFrames({ id: "resp_pre", text: "Resposta completa" });
  const texts = frameTexts(all);
  let seenKey;
  harness.simulator.setInference(() => { throw new Error("unreachable"); });
  harness.hostFetch = async (input, init) => {
    if (String(input).includes("/v1/inference/")) {
      seenKey = new Headers(init.headers).get("idempotency-key");
      harness.simulator.recovery.put({
        id: "req-pre-1",
        idempotencyKey: seenKey,
        credential: TOKEN_A,
        statusScript: [{ status: "uncertain", retry: 0, maxRetries: 3, resumeSupported: true }],
        events: recoveryEvents(all),
      });
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
      });
    }
    return harness.simulator.fetch(input, init);
  };
  harness.provider = createGatewayProvider({
    catalog: harness.store,
    async activeProfile() { return harness.profile; },
    isProfileActive: (candidate) => candidate.account === ACCOUNT_A && candidate.credential === TOKEN_A,
    clientFor: () => harness.client,
    async onUnauthorized() {},
    async onForbidden() {},
    inference: {
      ledger: harness.ledger,
      recovery: harness.recovery,
      fetchImpl: harness.hostFetch,
      timeoutMs: 40,
    },
  });
  const events = [];
  const stream = harness.provider.streamSimple(harness.model(), systemContext([user("pre-headers loss")]), {
    apiKey: TOKEN_A, sessionId: harness.state.sessionId,
  });
  for await (const event of stream) events.push(event);
  assertEventInvariants(events, "done");
  const done = events.at(-1);
  const text = done.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  assert.equal(text, "Resposta completa");
  const calls = harness.simulator.recovery.calls();
  const byKey = calls.find((call) => call.method === "GET" && call.path === "/v1/requests/by-key");
  assert.ok(byKey, "pre-headers recovery did not use /v1/requests/by-key");
  assert.equal(byKey.idempotencyKey, seenKey);
  assert.equal(byKey.authorization, `Bearer ${TOKEN_A}`);
  const resumeCall = calls.find((call) => call.method === "GET" && call.path.startsWith("/v1/jobs/req-pre-1/events"));
  assert.ok(resumeCall, "pre-headers recovery did not resume the job events");
  assert.equal(resumeCall.path, "/v1/jobs/req-pre-1/events?after=0");
  assert.equal(harness.entries.every((entry) => !entry.logicalId || entry.logicalId === "req-pre-1"), true);
  console.log("  pre-headers loss recovers by Idempotency-Key ok");
}

console.log("gateway recovery smoke: server-coordinated retries stop at one initial generation");
{
  const harness = createHarness();
  const all = responseFrames({ id: "resp_retry", text: "nunca" });
  const texts = frameTexts(all);
  harness.simulator.setInference((call) => {
    harness.simulator.recovery.put({
      id: "req-retry-1",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [
        { status: "recovering", retry: 1, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 2, maxRetries: 3, resumeSupported: true },
        { status: "recovering", retry: 3, maxRetries: 3, resumeSupported: true },
        { status: "failed", retry: 3, maxRetries: 3, resumeSupported: false },
      ],
      events: [],
    });
    return sseResponse(texts[0], { "x-request-id": "req-retry-1" });
  });
  const result = await harness.run(systemContext([user("retry budget")]));
  assertEventInvariants(result.events, "error");
  const message = result.last.error;
  assert.equal(message.stopReason, "error");
  assert.deepEqual(message.content, []);
  assertNonRetryableMessage(message.errorMessage, "retry budget exhausted");
  assert.match(message.errorMessage, /recovery_blocked/);
  assert.match(message.errorMessage, /resume_supported=false/);
  assert.match(message.errorMessage, /Known history was preserved/);
  assert.match(message.errorMessage, /continue manually/);
  assert.match(message.errorMessage, /Request ID: req-retry-1/);
  assert.match(message.errorMessage, /Idempotency-Key: pi-[a-f0-9]{40}/);
  assert.equal(harness.simulator.inferenceRequests().length, 1, "client issued a fifth generation call");
  assert.deepEqual(harness.statuses.filter((value) => value !== undefined), ["Retomando 1/3", "Retomando 2/3", "Retomando 3/3"]);
  assert.equal(harness.statuses.includes("Retomando 4/3"), false);
  const diagnostic = message.diagnostics.find((entry) => entry.type === "gateway_inference_error")?.details;
  assert.equal(diagnostic.code, "recovery_blocked");
  assert.equal(diagnostic.phase, "incomplete");
  assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
  assert.equal(diagnostic.recovery.retryable, false);
  assert.equal(diagnostic.retryable, false);
  assert.equal(diagnostic.ambiguous, true);
  assert.equal(diagnostic.logicalId, "req-retry-1");
  assert.match(diagnostic.idempotencyKey, /^pi-[a-f0-9]{40}$/);
  assert.equal(harness.entries.at(-1).state, "failed");
  console.log("  server-coordinated retry budget ok");
}

console.log("gateway recovery smoke: no safe replay keeps history and explains uncertainty");
{
  const harness = createHarness();
  const all = responseFrames({ id: "resp_uncertain", text: "parcial" });
  const texts = frameTexts(all);
  harness.simulator.setInference((call) => {
    harness.simulator.recovery.put({
      id: "req-uncertain-1",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      statusScript: [{ status: "uncertain", retry: 1, maxRetries: 3, resumeSupported: true }],
      eventsMode: "uncertain",
      events: recoveryEvents(all).slice(0, 3),
    });
    return sseResponse(texts[0] + texts[1], { "x-request-id": "req-uncertain-1" });
  });
  const result = await harness.run(systemContext([user("no safe replay")]));
  assertEventInvariants(result.events, "error");
  const message = result.last.error;
  assert.equal(message.stopReason, "error");
  assert.deepEqual(message.content, [], "a failed stream fabricated content");
  assertNonRetryableMessage(message.errorMessage, "no safe replay");
  assert.match(message.errorMessage, /recovery_blocked/);
  assert.match(message.errorMessage, /safe replay is not available/);
  assert.match(message.errorMessage, /Known history was preserved/);
  assert.match(message.errorMessage, /Request ID: req-uncertain-1/);
  assert.equal(harness.simulator.inferenceRequests().length, 1);
  const diagnostic = message.diagnostics.find((entry) => entry.type === "gateway_inference_error")?.details;
  assert.equal(diagnostic.code, "recovery_blocked");
  assert.equal(diagnostic.recovery.decision, "inspect-by-idempotency-key");
  console.log("  no safe replay ok");
}

console.log("gateway recovery smoke: explicit abort requests cancellation of its own job");
{
  const harness = createHarness({ timing: { waitTimeoutMs: 60 } });
  const gate = createGate();
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const chunks = frameTexts(responseFrames({ id: "resp_abort", text: "cortado" }));
  harness.simulator.setInference((call) => {
    harness.simulator.recovery.put({
      id: "req-abort-1",
      idempotencyKey: call.idempotencyKey,
      credential: TOKEN_A,
      status: "running",
      resumeSupported: true,
      cancelMode: "pending",
      events: [],
    });
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(chunks[0]));
        started();
        await gate.promise;
        try { controller.close(); } catch { /* aborted */ }
      },
      cancel() { gate.release(); },
    }), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req-abort-1" } });
  });
  const abort = new AbortController();
  const events = [];
  const run = (async () => {
    for await (const event of harness.provider.streamSimple(harness.model(), systemContext([user("abort me")]), {
      apiKey: TOKEN_A, sessionId: harness.state.sessionId, signal: abort.signal,
    })) events.push(event);
  })();
  await startedPromise;
  abort.abort();
  await run;
  assert.equal(events.at(-1)?.type, "error");
  assert.equal(events.at(-1).reason, "aborted");
  assert.equal(events.at(-1).error.stopReason, "aborted");
  assert.equal(harness.ledger.latest().status, "aborted");
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (harness.simulator.recovery.calls().some((call) => call.method === "POST" && call.path.endsWith("/cancel"))) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  const cancelCall = harness.simulator.recovery.calls().find((call) => call.method === "POST" && call.path === "/v1/jobs/req-abort-1/cancel");
  assert.ok(cancelCall, "explicit abort did not request job cancellation");
  assert.equal(cancelCall.authorization, `Bearer ${TOKEN_A}`);
  assert.match(cancelCall.body, /Explicit cancellation from PI/);
  assert.equal(cancelCall.body.includes(TOKEN_A), false);
  assert.equal(harness.simulator.recovery.get("req-abort-1").status, "cancel_pending");
  assert.equal(harness.notices.some((notice) => /cancellation pending/i.test(notice.message)), true);
  assert.equal(harness.notices.some((notice) => /Request ID: req-abort-1/.test(notice.message)), true);
  assert.equal(harness.statuses.includes("Cancelamento pendente"), true);
  assert.equal(harness.entries.at(-1).state, "cancel_pending", "pending cancellation was not persisted as cancel_pending");
  assert.equal(harness.simulator.inferenceRequests().length, 1, "abort issued another generation");
  console.log("  explicit abort cancellation ok");
}

console.log("gateway recovery smoke: cancellation outcomes and ownership");
{
  const harness = createHarness({ extraAccounts: true });
  const keyConfirmed = `pi-${"b".repeat(40)}`;
  harness.simulator.recovery.put({
    id: "req-cancel-2", idempotencyKey: keyConfirmed, credential: TOKEN_A, status: "running",
    resumeSupported: true, cancelMode: "confirmed", events: [],
  });
  const confirmed = await cancelRecoveryJob(harness.client, { logicalId: "req-cancel-2", idempotencyKey: keyConfirmed }, "Explicit cancellation from PI");
  assert.equal(confirmed.kind, "confirmed");
  assert.equal(confirmed.requestId, "req-cancel-2");
  assert.equal(harness.simulator.recovery.get("req-cancel-2").status, "cancelled");

  const keyKey = `pi-${"d".repeat(40)}`;
  harness.simulator.recovery.put({
    id: "req-cancel-3", idempotencyKey: keyKey, credential: TOKEN_A, status: "running",
    resumeSupported: true, cancelMode: "confirmed", events: [],
  });
  const byKey = await cancelRecoveryJob(harness.client, { idempotencyKey: keyKey }, "Explicit cancellation from PI");
  assert.equal(byKey.kind, "confirmed");
  assert.equal(byKey.requestId, "req-cancel-3");
  assert.equal(harness.simulator.recovery.calls().some((call) => call.path === "/v1/requests/by-key" && call.idempotencyKey === keyKey), true);

  const keyDone = `pi-${"c".repeat(40)}`;
  harness.simulator.recovery.put({
    id: "req-cancel-4", idempotencyKey: keyDone, credential: TOKEN_A, status: "succeeded",
    resumeSupported: true, cancelMode: "not-cancellable", events: [],
  });
  const completed = await cancelRecoveryJob(harness.client, { logicalId: "req-cancel-4", idempotencyKey: keyDone }, "Explicit cancellation from PI");
  assert.equal(completed.kind, "not-cancellable");
  assert.equal(completed.status, "succeeded");
  assert.equal(harness.simulator.recovery.get("req-cancel-4").status, "succeeded");

  const keyForeign = `pi-${"e".repeat(40)}`;
  harness.simulator.recovery.put({
    id: "req-cancel-5", idempotencyKey: keyForeign, credential: TOKEN_A, status: "running",
    resumeSupported: true, cancelMode: "confirmed", events: [],
  });
  const foreign = await cancelRecoveryJob(harness.clientB, { logicalId: "req-cancel-5", idempotencyKey: keyForeign }, "Explicit cancellation from PI");
  assert.equal(foreign.kind, "not-found", "another identity cancelled a job it does not own");
  assert.equal(harness.simulator.recovery.get("req-cancel-5").status, "running");
  console.log("  cancellation outcomes and ownership ok");
}

console.log("gateway recovery smoke: reopened step replays resumed events without a new POST");
{
  const harness = createHarness();
  const all = responseFrames({ id: "resp_replay", text: "Continue sem repetir" });
  const events = recoveryEvents(all);
  const checkpoint = {
    version: 1, stepId: "step-replay", idempotencyKey: `pi-${"f".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: harness.state.sessionId, branchLeafId: "leaf-1", state: "pending", updatedAt: 1,
  };
  harness.simulator.recovery.put({
    id: "req-replay-1", idempotencyKey: checkpoint.idempotencyKey, credential: TOKEN_A,
    status: "succeeded", retry: 0, maxRetries: 3, resumeSupported: true, events,
  });
  const branch = [
    { id: "leaf-1", type: "message", message: { role: "user", content: "oi" } },
    { id: "cp-replay", parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: checkpoint },
  ];
  const prepared = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(prepared.kind, "replay");
  assert.equal(prepared.plan.jobId, "req-replay-1");
  assert.equal(prepared.plan.after, 0);
  assert.equal(harness.recovery.takeReplay({ profile: harness.profile, route: checkpoint.route })?.jobId, "req-replay-1");
  assert.equal(harness.recovery.takeReplay({ profile: harness.profile, route: checkpoint.route }), undefined, "replay plan was consumed twice");
  harness.recovery.releaseClaim("step-replay");
  harness.recovery.restorePending(checkpoint);
  const second = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(second.kind, "replay");
  const result = await harness.run(systemContext([user("continuation")]));
  assertEventInvariants(result.events, "done");
  const text = result.last.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  assert.equal(text, "Continue sem repetir");
  assert.equal(harness.simulator.inferenceRequests().length, 0, "replay issued a new generation POST");
  const resumeCall = harness.simulator.recovery.calls().find((call) => call.path.startsWith("/v1/jobs/req-replay-1/events"));
  assert.ok(resumeCall, "replay did not request resumed job events");
  assert.equal(resumeCall.path, "/v1/jobs/req-replay-1/events?after=0");
  assert.equal(resumeCall.authorization, `Bearer ${TOKEN_A}`);
  assert.equal(result.ledger.stepId, "step-replay", "replayed stream did not keep the interrupted step identity");
  assert.equal(result.ledger.idempotencyKey, checkpoint.idempotencyKey);
  assert.equal(result.ledger.logicalId, "req-replay-1");
  assert.equal(result.ledger.status, "completed");
  harness.recovery.completeStep(result.ledger.stepId);
  assert.equal(harness.entries.at(-1).state, "completed");
  assert.equal(harness.entries.at(-1).stepId, "step-replay");
  assert.equal(harness.entries.at(-1).logicalId, "req-replay-1");
  assert.equal(harness.recovery.pendingForStep("step-replay"), undefined);
  const claimKey = gatewayRecoveryClaimKey({
    origin: ORIGIN, account: ACCOUNT_A, sessionId: harness.state.sessionId, stepId: "step-replay",
    logicalId: "req-replay-1", idempotencyKey: checkpoint.idempotencyKey,
  });
  const settledClaim = readRecoveryClaim(harness.claimDir, claimKey);
  assert.equal(settledClaim?.state, "settled", "replay claim was not settled after completion");
  assert.equal(settledClaim?.outcome, "completed");
  assert.equal(JSON.stringify(settledClaim).includes(TOKEN_A), false, "claim leaked the device credential");
  console.log("  reopened step replay ok");
}

console.log("gateway recovery smoke: replay refuses confirmed tools, missing replay and foreign profile");
{
  const harness = createHarness();
  const checkpoint = {
    version: 1, stepId: "step-tool", idempotencyKey: `pi-${"1".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: harness.state.sessionId, branchLeafId: "leaf-1", state: "pending", updatedAt: 1,
  };
  const toolEvents = [
    { sequence: 1, eventId: "e1", eventType: "response.created", cursor: "1", confirmed: true, frame: "" },
    { sequence: 2, eventId: "e2", eventType: "response.output_item.done", cursor: "2", toolCallIds: ["call_1"], confirmed: true, frame: "" },
  ];
  harness.simulator.recovery.put({
    id: "req-tool-1", idempotencyKey: checkpoint.idempotencyKey, credential: TOKEN_A,
    status: "uncertain", retry: 0, maxRetries: 3, resumeSupported: true, events: toolEvents,
  });
  const branchFor = (cp, extra = []) => [
    { id: "leaf-1", type: "message", message: { role: "user", content: "oi" } },
    ...extra,
    { id: `cp-${cp.stepId}`, parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: cp },
  ];
  const toolBranch = branchFor(checkpoint, [
    { id: "msg-tool", parentId: "leaf-1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: {} }] } },
  ]);
  const toolPrepared = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch: toolBranch });
  assert.equal(toolPrepared.kind, "unavailable");
  assert.equal(toolPrepared.code, "tool_effect_uncertain");
  assert.equal(toolPrepared.terminal, undefined, "an uncertain tool effect must keep the checkpoint pending");
  assert.equal(harness.recovery.takeReplay({ profile: harness.profile, route: checkpoint.route }), undefined, "unsafe tool replay armed a replay plan");

  const missingCheckpoint = { ...checkpoint, stepId: "step-missing", idempotencyKey: `pi-${"2".repeat(40)}` };
  const missing = await harness.recovery.prepareReplay({ checkpoint: missingCheckpoint, profile: harness.profile, branch: branchFor(missingCheckpoint) });
  assert.equal(missing.kind, "not-found");

  const noReplayCheckpoint = { ...checkpoint, stepId: "step-noreplay", idempotencyKey: `pi-${"3".repeat(40)}` };
  harness.simulator.recovery.put({
    id: "req-noreplay-1", idempotencyKey: noReplayCheckpoint.idempotencyKey, credential: TOKEN_A,
    status: "failed", retry: 3, maxRetries: 3, resumeSupported: false, events: [],
  });
  const noReplay = await harness.recovery.prepareReplay({ checkpoint: noReplayCheckpoint, profile: harness.profile, branch: branchFor(noReplayCheckpoint) });
  assert.equal(noReplay.kind, "unavailable");
  assert.equal(noReplay.code, "recovery_blocked");
  assert.equal(noReplay.terminal, true, "a confirmed terminal job outcome must close the checkpoint");

  const foreignCheckpoint = { ...checkpoint, stepId: "step-foreign", idempotencyKey: `pi-${"4".repeat(40)}`, account: ACCOUNT_B, credentialRef: gatewayRecoveryCredentialRef(TOKEN_B) };
  const foreign = restorePendingRecovery({
    branch: [{ type: "custom", customType: "gateway-recovery", data: foreignCheckpoint }],
    profile: harness.profile,
    sessionId: harness.state.sessionId,
  });
  assert.equal(foreign.checkpoint, undefined);
  assert.equal(foreign.reason, "identity");
  assert.equal(harness.simulator.recovery.calls().some((call) => call.path.includes("req-foreign")), false);
  console.log("  replay refusals ok");
}


console.log("gateway recovery smoke: durable per-step replay claim");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-claim-test-"));
  const key = gatewayRecoveryClaimKey({
    origin: ORIGIN, account: ACCOUNT_A, sessionId: "s-claim", stepId: "step-claim",
    logicalId: "req-claim", idempotencyKey: `pi-${"7".repeat(40)}`,
  });
  const base = {
    directory: dir, key, stepId: "step-claim", logicalId: "req-claim",
    idempotencyKey: `pi-${"7".repeat(40)}`, sessionId: "s-claim",
  };
  const first = acquireRecoveryClaim(base);
  assert.equal(first.acquired, true);
  const second = acquireRecoveryClaim(base);
  assert.equal(second.acquired, false);
  assert.equal(second.reason, "held");
  assert.equal(second.owner?.pid, process.pid);
  releaseRecoveryClaim({ path: first.handle.path, key: first.handle.key, token: "not-the-owner" });
  assert.equal(readRecoveryClaim(dir, key)?.state, "claimed", "a foreign owner released the claim");
  const claimFile = path.join(dir, `${key}.claim`);
  const claimedRecord = readRecoveryClaim(dir, key);
  // an old claim with a live owner is never taken over, regardless of age or legacy expiry fields
  const liveOld = {
    ...claimedRecord,
    createdAt: Date.now() - 24 * 60 * 60 * 1000,
    expiresAt: Date.now() - 60_000,
    state: "settled",
  };
  const liveRecord = { ...liveOld, state: "claimed" };
  fs.writeFileSync(claimFile, JSON.stringify(liveRecord));
  const liveAgain = acquireRecoveryClaim(base);
  assert.equal(liveAgain.acquired, false, "a live owner lost the claim because of age");
  assert.equal(liveAgain.reason, "held");
  assert.equal(JSON.parse(fs.readFileSync(claimFile, "utf8")).owner.token, liveRecord.owner.token, "a live owner claim was rewritten");
  // different host cannot be verified as dead: still fail closed
  const foreignHost = { ...liveRecord, owner: { pid: 999_999, host: "some-other-host.invalid", token: "foreign-owner" } };
  fs.writeFileSync(claimFile, JSON.stringify(foreignHost));
  const foreign = acquireRecoveryClaim(base);
  assert.equal(foreign.acquired, false, "an unverifiable owner claim was taken over");
  assert.equal(foreign.reason, "held");
  // dead owner on the same host is taken over atomically
  const deadOwner = { ...liveRecord, owner: { pid: 999_999, host: os.hostname(), token: "dead" }, createdAt: Date.now() - 3_600_000 };
  fs.writeFileSync(claimFile, JSON.stringify(deadOwner));
  const takeoverDead = acquireRecoveryClaim(base);
  assert.equal(takeoverDead.acquired, true, "a dead owner claim blocked recovery");
  assert.notEqual(takeoverDead.handle.token, first.handle.token);
  assert.equal(readRecoveryClaim(dir, key)?.owner.pid, process.pid);
  assert.equal(readRecoveryClaim(dir, key)?.state, "claimed");
  // a settled claim is immutable and never taken over, even with a dead owner and old timestamps
  settleRecoveryClaim(takeoverDead.handle, "completed");
  const settledContent = fs.readFileSync(claimFile, "utf8");
  const settledDead = { ...JSON.parse(settledContent), owner: { pid: 999_999, host: os.hostname(), token: "dead-after-settle" }, createdAt: Date.now() - 1_000_000 };
  fs.writeFileSync(claimFile, JSON.stringify(settledDead));
  const settledSnapshot = fs.readFileSync(claimFile, "utf8");
  const afterSettle = acquireRecoveryClaim(base);
  assert.equal(afterSettle.acquired, false, "a settled claim was reclaimable");
  assert.equal(afterSettle.reason, "held");
  assert.equal(fs.readFileSync(claimFile, "utf8"), settledSnapshot, "a settled claim was rewritten");
  const otherKey = gatewayRecoveryClaimKey({
    origin: ORIGIN, account: ACCOUNT_A, sessionId: "s-claim", stepId: "step-other",
    logicalId: "req-other", idempotencyKey: `pi-${"8".repeat(40)}`,
  });
  const other = acquireRecoveryClaim({ ...base, key: otherKey, stepId: "step-other", logicalId: "req-other", idempotencyKey: `pi-${"8".repeat(40)}` });
  assert.equal(other.acquired, true);
  assert.equal(acquireRecoveryClaim({ ...base, key: "../escape" }).acquired, false);
  console.log("  durable replay claim ok");
}

console.log("gateway recovery smoke: competing processes yield a single claim winner");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-claim-race-"));
  const sdkRoot = resolvePiSdkRoot(import.meta.url);
  const jitiUrl = pathToFileURL(path.join(sdkRoot, "node_modules", "jiti", "lib", "jiti.mjs")).href;
  const modulePath = path.join(repoRoot, "extensions/gateway/recovery-claim.ts");
  const workerScript = `const { createJiti } = await import(${JSON.stringify(jitiUrl)});
const jiti = createJiti(import.meta.url, { fsCache: false });
const mod = await jiti.import(${JSON.stringify(modulePath)});
const input = JSON.parse(process.env.CLAIM_INPUT);
const result = mod.acquireRecoveryClaim(input);
process.stdout.write(JSON.stringify(result));
if (result.acquired) await new Promise((resolve) => setTimeout(resolve, Number(process.env.CLAIM_HOLD_MS ?? "0")));`;
  const spawnWorker = (input, holdMs = 600) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
      env: { ...process.env, CLAIM_INPUT: JSON.stringify(input), CLAIM_HOLD_MS: String(holdMs) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`claim worker failed (${code}): ${stderr.slice(-500)}`));
      }
    });
  });
  for (let round = 0; round < 4; round += 1) {
    const key = gatewayRecoveryClaimKey({
      origin: ORIGIN, account: ACCOUNT_A, sessionId: "s-race", stepId: `step-race-${round}`,
      logicalId: `req-race-${round}`, idempotencyKey: `pi-${String(round).repeat(40)}`,
    });
    const input = {
      directory: dir, key, stepId: `step-race-${round}`, logicalId: `req-race-${round}`,
      idempotencyKey: `pi-${String(round).repeat(40)}`, sessionId: "s-race",
    };
    const results = await Promise.all(Array.from({ length: 4 }, () => spawnWorker(input)));
    const winners = results.filter((result) => result.acquired);
    assert.equal(winners.length, 1, `round ${round}: ${winners.length} claim winners`);
    assert.equal(readRecoveryClaim(dir, key)?.owner.token, winners[0].handle.token);
  }
  for (let round = 0; round < 3; round += 1) {
    const key = gatewayRecoveryClaimKey({
      origin: ORIGIN, account: ACCOUNT_A, sessionId: "s-takeover", stepId: `step-dead-${round}`,
      logicalId: `req-dead-${round}`, idempotencyKey: `pi-${String(round + 4).repeat(40)}`,
    });
    const input = {
      directory: dir, key, stepId: `step-dead-${round}`, logicalId: `req-dead-${round}`,
      idempotencyKey: `pi-${String(round + 4).repeat(40)}`, sessionId: "s-takeover",
    };
    const dead = {
      version: 1, key, stepId: input.stepId, logicalId: input.logicalId, idempotencyKey: input.idempotencyKey,
      sessionId: input.sessionId,
      owner: { pid: 999_999, host: os.hostname(), token: "dead-owner" },
      state: "claimed", createdAt: Date.now() - 86_400_000,
    };
    fs.writeFileSync(path.join(dir, `${key}.claim`), JSON.stringify(dead));
    const results = await Promise.all(Array.from({ length: 4 }, () => spawnWorker(input)));
    const winners = results.filter((result) => result.acquired);
    assert.equal(winners.length, 1, `takeover round ${round}: ${winners.length} winners`);
    assert.equal(readRecoveryClaim(dir, key)?.owner.token, winners[0].handle.token);
  }
  console.log("  single claim winner ok");
}

console.log("gateway recovery smoke: replay fails closed when the claim is held or settled");
{
  const harness = createHarness();
  const all = responseFrames({ id: "resp_claimed", text: "nao repetir" });
  const checkpoint = {
    version: 1, stepId: "step-claimed", idempotencyKey: `pi-${"9".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: harness.state.sessionId, branchLeafId: "leaf-1", state: "pending", updatedAt: 1,
  };
  harness.simulator.recovery.put({
    id: "req-claimed-1", idempotencyKey: checkpoint.idempotencyKey, credential: TOKEN_A,
    status: "succeeded", resumeSupported: true, events: recoveryEvents(all),
  });
  const branch = [
    { id: "leaf-1", type: "message", message: { role: "user", content: "oi" } },
    { id: "cp-claimed", parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: checkpoint },
  ];
  const key = gatewayRecoveryClaimKey({
    origin: ORIGIN, account: ACCOUNT_A, sessionId: harness.state.sessionId, stepId: checkpoint.stepId,
    logicalId: "req-claimed-1", idempotencyKey: checkpoint.idempotencyKey,
  });
  const external = acquireRecoveryClaim({
    directory: harness.claimDir, key, stepId: checkpoint.stepId, logicalId: "req-claimed-1",
    idempotencyKey: checkpoint.idempotencyKey, sessionId: harness.state.sessionId,
  });
  assert.equal(external.acquired, true);
  const blocked = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(blocked.kind, "unavailable");
  assert.equal(blocked.code, "replay_claimed");
  assert.equal(blocked.terminal, undefined, "a held claim must keep the checkpoint pending");
  assert.match(blocked.detail, /no tool will run again/);
  assert.equal(harness.recovery.takeReplay({ profile: harness.profile, route: checkpoint.route }), undefined, "a held claim armed a replay plan");
  assert.equal(harness.entries.length, 0, "a blocked replay appended a terminal checkpoint");
  releaseRecoveryClaim(external.handle);
  const armed = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(armed.kind, "replay");
  harness.recovery.discardPreparedReplay();
  assert.equal(readRecoveryClaim(harness.claimDir, key), undefined, "a discarded replay kept the claim");
  const done = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(done.kind, "replay");
  harness.recovery.restorePending(checkpoint);
  const result = await harness.run(systemContext([user("continuation")]));
  assertEventInvariants(result.events, "done");
  harness.recovery.completeStep(result.ledger.stepId);
  assert.equal(readRecoveryClaim(harness.claimDir, key)?.state, "settled");
  const stale = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(stale.kind, "unavailable");
  assert.equal(stale.code, "replay_claimed", "a stale process reclaimed a settled step");
  console.log("  replay claim fail-closed ok");
}

console.log("gateway recovery smoke: cancel_pending checkpoint persists and resolves on confirmed terminal");
{
  const harness = createHarness({ timing: { waitTimeoutMs: 60 } });
  const checkpoint = {
    version: 1, stepId: "step-cancel", idempotencyKey: `pi-${"c".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: harness.state.sessionId, branchLeafId: "leaf-1", state: "cancel_pending", updatedAt: 1,
  };
  const branch = [
    { id: "leaf-1", type: "message", message: { role: "user", content: "oi" } },
    { id: "cp-cancel", parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: checkpoint },
  ];
  const restored = restorePendingRecovery({ branch, profile: harness.profile, sessionId: harness.state.sessionId });
  assert.equal(restored.checkpoint?.stepId, "step-cancel");
  assert.equal(restored.checkpoint?.state, "cancel_pending");
  harness.simulator.recovery.put({
    id: "req-cancel-9", idempotencyKey: checkpoint.idempotencyKey, credential: TOKEN_A,
    status: "cancel_pending", resumeSupported: true, events: [],
  });
  const pending = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(pending.kind, "cancel-pending");
  assert.equal(pending.requestId, "req-cancel-9");
  harness.simulator.recovery.patch("req-cancel-9", { status: "cancelled" });
  const resolved = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch });
  assert.equal(resolved.kind, "unavailable");
  assert.equal(resolved.terminal, true, "a confirmed cancellation must close the checkpoint");
  assert.equal(resolved.terminalState, "aborted");
  console.log("  cancel_pending checkpoint persistence ok");
}

console.log("gateway recovery smoke: ambiguous failures preserve the checkpoint and confirmed failures close it");
{
  let metadataDown = true;
  const harness = createHarness({
    recoveryFetch: (base) => async (input, init) => (metadataDown && String(input).includes("/v1/requests/"))
      ? Response.json({ error: { code: "upstream_error", message: "temporary metadata outage", retryable: true } }, { status: 503 })
      : base(input, init),
  });
  const all = responseFrames({ id: "resp_ambig", text: "Depois recuperado" });
  const texts = frameTexts(all);
  harness.simulator.setInference((call) => {
    harness.simulator.recovery.put({
      id: "req-ambig-1", idempotencyKey: call.idempotencyKey, credential: TOKEN_A,
      status: "uncertain", retry: 0, maxRetries: 3, resumeSupported: true, events: recoveryEvents(all),
    });
    return sseResponse(texts[0], { "x-request-id": "req-ambig-1" });
  });
  const failed = await harness.run(systemContext([user("ambiguous")]));
  assertEventInvariants(failed.events, "error");
  assert.match(failed.last.error.errorMessage, /recovery_blocked/);
  assert.match(failed.last.error.errorMessage, /could not be read/);
  assert.match(failed.last.error.errorMessage, /Request ID: req-ambig-1/);
  assertNonRetryableMessage(failed.last.error.errorMessage, "ambiguous metadata failure");
  assert.equal(harness.entries.at(-1).state, "pending", "an ambiguous failure closed the checkpoint");
  metadataDown = false;
  const checkpoint = harness.entries.find((entry) => entry.logicalId === "req-ambig-1");
  assert.ok(checkpoint);
  const branch = [
    { id: "leaf-1", type: "message", message: { role: "user", content: "ambiguous" } },
    { id: "cp-ambig", parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: checkpoint },
  ];
  const restored = restorePendingRecovery({ branch, profile: harness.profile, sessionId: harness.state.sessionId });
  assert.equal(restored.checkpoint?.stepId, checkpoint.stepId);
  harness.recovery.restorePending(checkpoint);
  const prepared = await harness.recovery.prepareReplay({ checkpoint: restored.checkpoint, profile: harness.profile, branch });
  assert.equal(prepared.kind, "replay", "reopen did not find the preserved checkpoint");
  const recovered = await harness.run(systemContext([user("continuation")]));
  assertEventInvariants(recovered.events, "done");
  const text = recovered.last.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  assert.equal(text, "Depois recuperado");
  harness.recovery.completeStep(recovered.ledger.stepId);
  assert.equal(harness.entries.at(-1).state, "completed");

  const confirmedHarness = createHarness();
  confirmedHarness.simulator.setInference(() => Response.json({ error: { code: "budget_exhausted", message: "Sem saldo.", binding_rule: "connection.week", retryable: false } }, { status: 429, headers: { "x-request-id": "gw-budget-unit" } }));
  const denied = await confirmedHarness.run(systemContext([user("budget")]));
  assert.equal(denied.last.type, "error");
  assert.equal(denied.last.error.stopReason, "error");
  assert.match(denied.last.error.errorMessage, /budget_exhausted/);
  assert.equal(confirmedHarness.entries.at(-1).state, "failed", "a confirmed pre-stream rejection did not close the checkpoint");
  console.log("  checkpoint preservation on ambiguous failures ok");
}

console.log("gateway recovery smoke: branch revalidation runs under the claim and releases it when the step progressed");
{
  let refreshedBranch;
  const harness = createHarness({ refreshBranch: () => refreshedBranch });
  const checkpoint = {
    version: 1, stepId: "step-under-claim", idempotencyKey: `pi-${"e".repeat(40)}`,
    route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" },
    origin: ORIGIN, account: ACCOUNT_A, credentialRef: gatewayRecoveryCredentialRef(TOKEN_A),
    sessionId: harness.state.sessionId, branchLeafId: "leaf-1", state: "pending", updatedAt: 1,
  };
  const toolEntries = [
    [1, { type: "response.created", response: { id: "resp_under" } }],
    [2, { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" } }],
    [3, { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: JSON.stringify({ path: "notes.txt" }) } }],
    [4, { type: "response.completed", response: { id: "resp_under", status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }],
  ];
  const events = recoveryEvents(toolEntries);
  harness.simulator.recovery.put({
    id: "req-under-claim", idempotencyKey: checkpoint.idempotencyKey, credential: TOKEN_A,
    status: "succeeded", resumeSupported: true, events,
  });
  const staleBranch = [
    { id: "leaf-1", type: "message", message: { role: "user", content: "oi" } },
    { id: "cp-under", parentId: "leaf-1", type: "custom", customType: "gateway-recovery", data: checkpoint },
  ];
  const key = gatewayRecoveryClaimKey({
    origin: ORIGIN, account: ACCOUNT_A, sessionId: harness.state.sessionId, stepId: checkpoint.stepId,
    logicalId: "req-under-claim", idempotencyKey: checkpoint.idempotencyKey,
  });
  refreshedBranch = [...staleBranch, {
    id: "msg-tool", parentId: "leaf-1", type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: {} }] },
  }];
  const overlapPrepared = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch: staleBranch });
  assert.equal(overlapPrepared.kind, "unavailable");
  assert.equal(overlapPrepared.code, "tool_effect_uncertain");
  assert.equal(readRecoveryClaim(harness.claimDir, key), undefined, "claim was not released after the tool revalidation");
  assert.equal(harness.recovery.takeReplay({ profile: harness.profile, route: checkpoint.route }), undefined);
  refreshedBranch = [...staleBranch, {
    id: "cp-done", parentId: "leaf-1", type: "custom", customType: "gateway-recovery",
    data: { ...checkpoint, state: "completed", updatedAt: 2 },
  }];
  const completedPrepared = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch: staleBranch });
  assert.equal(completedPrepared.kind, "cancelled");
  assert.equal(readRecoveryClaim(harness.claimDir, key), undefined, "claim was not released when the step was already complete");
  refreshedBranch = staleBranch;
  const ready = await harness.recovery.prepareReplay({ checkpoint, profile: harness.profile, branch: staleBranch });
  assert.equal(ready.kind, "replay");
  assert.equal(readRecoveryClaim(harness.claimDir, key)?.state, "claimed");
  harness.recovery.discardPreparedReplay();
  assert.equal(readRecoveryClaim(harness.claimDir, key), undefined, "a discarded replay kept the claim");
  console.log("  branch revalidation under the claim ok");
}

console.log("gateway recovery smoke: PASS");
