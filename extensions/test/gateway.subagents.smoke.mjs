import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { establishIsolation, sandboxRoot } from "./lib/isolated-test.mjs";
import { resolvePiSdkRoot } from "./lib/pi-sdk.mjs";
import { trySymlinkFile } from "./lib/test-symlink.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sandbox = sandboxRoot();
const sdkRoot = resolvePiSdkRoot(import.meta.url);
const require = createRequire(import.meta.url);
const { createJiti } = require(path.join(sdkRoot, "node_modules/jiti/lib/jiti.cjs"));
const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(sdkRoot, "dist/index.js"),
    "@earendil-works/pi-ai/models": path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/models.js"),
    "@earendil-works/pi-ai": path.join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
    "@earendil-works/pi-tui": path.join(sdkRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  },
});
const {
  GATEWAY_DELEGATION_ENV, GATEWAY_DELEGATION_MAX_DEPTH, isValidGatewaySessionId, isValidDelegationToken,
  hashDelegationToken, gatewayProfileReferenceGeneration, gatewayDelegationsDir, gatewayPolicyDir,
  issueDelegationGrant, readDelegationGrant, revokeDelegationGrantsForParent, validateDelegationGrant, renewDelegationGrantsForParent,
  gatewayDelegationTtlMs, gatewayDelegationHeartbeatMs,
  writeGatewaySessionPolicy, readGatewaySessionPolicy, clearGatewaySessionPolicy, gatewayPolicyActive,
  readGatewaySessionHeader, gatewayAncestorSessions, requestGatewayDelegationToken,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/delegation.ts"));
const {
  classifyGatewayFallback, gatewayAccessActive, gatewayAuthorizedModels, gatewayFallbackChain,
  gatewayAccessBlockedMessage, gatewayModeConfigured, gatewayPolicyForContext,
} = await jiti.import(path.join(repoRoot, "extensions/gateway/access.ts"));
const { createGatewayExtension } = await jiti.import(path.join(repoRoot, "extensions/gateway/index.ts"));
const { gatewayCredentialAccount, gatewayProfileAccount } = await jiti.import(path.join(repoRoot, "extensions/gateway/identity.ts"));
const { GatewayError } = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const { describeGatewayHttpError, describeGatewayStreamFailure, describeGatewayLocalDenial, describeGatewayCancellation } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GATEWAY_INFERENCE_UNREPORTED_USAGE } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-state.ts"));
const fallbackModule = await jiti.import(path.join(repoRoot, "extensions/model-fallback.ts"));

const ORIGIN = "https://gateway.synthetic.invalid";
const TOKEN = "synthetic-delegated-device-token";
const IDENTITY = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
const ACCOUNT = gatewayCredentialAccount(ORIGIN, IDENTITY);
const sessionsRoot = path.join(sandbox, "agent", "sessions");
const projectDir = path.join(sessionsRoot, "--synthetic-project--");

function seedSession(id, extra = {}) {
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, ...extra })}\n`);
  return file;
}

console.log("gateway subagents smoke: validated session header chain for policy inheritance");
{
  const parentFile = seedSession("parent-1");
  const childHeader = { parentSession: parentFile };
  const childFile = seedSession("child-1", childHeader);
  const grandchildFile = seedSession("grandchild-1", { parentSession: childFile });
  assert.deepEqual(readGatewaySessionHeader(parentFile, [sessionsRoot]), { id: "parent-1" });
  assert.equal(readGatewaySessionHeader(childFile, [sessionsRoot])?.parentSession, parentFile);
  assert.equal(readGatewaySessionHeader(path.join(sandbox, "home", "outside.jsonl"), [sessionsRoot]), undefined, "a file outside the session root is rejected");
  fs.writeFileSync(path.join(sandbox, "home", "outside.jsonl"), fs.readFileSync(parentFile));
  assert.equal(readGatewaySessionHeader(path.join(sandbox, "home", "outside.jsonl"), [sessionsRoot]), undefined);
  const wrongName = path.join(projectDir, "2026-01-01T00-00-00-000Z_other.jsonl");
  fs.writeFileSync(wrongName, fs.readFileSync(parentFile));
  assert.equal(readGatewaySessionHeader(wrongName, [sessionsRoot]), undefined, "a header id that does not match the file name is rejected");
  const notSession = path.join(projectDir, "2026-01-01T00-00-00-000Z_notas.jsonl");
  fs.writeFileSync(notSession, `${JSON.stringify({ type: "message", id: "notas" })}\n`);
  assert.equal(readGatewaySessionHeader(notSession, [sessionsRoot]), undefined);
  assert.equal(readGatewaySessionHeader(`${parentFile}.txt`, [sessionsRoot]), undefined);
  assert.equal(readGatewaySessionHeader("relative_/path.jsonl", [sessionsRoot]), undefined);
  assert.equal(isValidGatewaySessionId("parent-1"), true);
  assert.equal(isValidGatewaySessionId("../evil"), false);
  assert.equal(isValidGatewaySessionId(""), false);
  const outsideNamed = path.join(sandbox, "home", "2026-01-01T00-00-00-000Z_escape-1.jsonl");
  fs.writeFileSync(outsideNamed, `${JSON.stringify({ type: "session", version: 3, id: "escape-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox })}\n`);
  const escapingLink = path.join(projectDir, "2026-01-01T00-00-00-000Z_escape-1.jsonl");
  if (trySymlinkFile(outsideNamed, escapingLink, "symlink delegation escape")) {
    assert.equal(readGatewaySessionHeader(escapingLink, [sessionsRoot]), undefined, "a symlink escaping the session root is rejected");
  }
  assert.deepEqual(gatewayAncestorSessions(childFile, [sessionsRoot]).map((entry) => [entry.sessionId, entry.depth]), [["child-1", 1], ["parent-1", 2]]);
  assert.deepEqual(gatewayAncestorSessions(grandchildFile, [sessionsRoot]).map((entry) => entry.sessionId), ["grandchild-1", "child-1", "parent-1"]);
  const escapedOutside = path.join(sandbox, "home", "outside.jsonl");
  const fakeChain = seedSession("chain-1", { parentSession: escapedOutside });
  assert.deepEqual(gatewayAncestorSessions(fakeChain, [sessionsRoot]).map((entry) => entry.sessionId), ["chain-1"], "walking stops when an ancestor is outside the session root");
  let cycleA = path.join(projectDir, "2026-01-01T00-00-00-000Z_cycle-a.jsonl");
  const cycleBFile = path.join(projectDir, "2026-01-01T00-00-00-000Z_cycle-b.jsonl");
  fs.writeFileSync(cycleA, `${JSON.stringify({ type: "session", version: 3, id: "cycle-a", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, parentSession: cycleBFile })}\n`);
  fs.writeFileSync(cycleBFile, `${JSON.stringify({ type: "session", version: 3, id: "cycle-b", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox, parentSession: cycleA })}\n`);
  assert.deepEqual(gatewayAncestorSessions(cycleA, [sessionsRoot]).map((entry) => entry.sessionId), ["cycle-a", "cycle-b"], "a cyclic parent chain terminates");
  const chainFiles = [];
  let parent = undefined;
  for (let depth = 1; depth <= GATEWAY_DELEGATION_MAX_DEPTH + 2; depth += 1) {
    const file = seedSession(`depth-${depth}`, parent ? { parentSession: parent } : {});
    chainFiles.push(file);
    parent = file;
  }
  assert.equal(gatewayAncestorSessions(chainFiles.at(-1), [sessionsRoot]).length, GATEWAY_DELEGATION_MAX_DEPTH, "ancestor walking is bounded");
}

console.log("gateway subagents smoke: gateway refusal classification");
{
  const context = { requestId: "req-1", route: { provider: "openai", operation: "responses", routeId: "route-resp-a", model: "gpt-6.3-astra" }, usage: GATEWAY_INFERENCE_UNREPORTED_USAGE };
  const messageOf = (description) => ({
    provider: "gateway", stopReason: "error", errorMessage: description.message,
    diagnostics: [{ type: "gateway_inference_error", details: description.diagnostic }],
  });
  const terminalCases = [
    ["unauthorized", new GatewayError("Gateway rejected the device credential; reauthenticate.", { code: "unauthorized", status: 401 })],
    ["forbidden", new GatewayError("The device is not authorized for this Gateway operation.", { code: "forbidden", status: 403 })],
    ["budget_exhausted", new GatewayError("The Gateway budget is exhausted.", { code: "budget_exhausted", status: 429, bindingRule: "connection.week" })],
    ["rate_limited", new GatewayError("The Gateway rate limit was reached.", { code: "rate_limited", status: 429 })],
    ["cancelled", new GatewayError("Gateway request was cancelled.", { code: "cancelled" })],
    ["timeout", new GatewayError("Gateway request timed out.", { code: "timeout" })],
    ["network", new GatewayError("Gateway request failed before receiving a response.", { code: "network" })],
    ["invalid_contract", new GatewayError("Gateway model catalog is incompatible with API /v1.", { code: "invalid_contract" })],
  ];
  for (const [label, error] of terminalCases) {
    const description = describeGatewayHttpError(error, context);
    const message = messageOf(description);
    assert.equal(classifyGatewayFallback(message), "terminal", `${label} must be terminal for fallback`);
    assert.equal(fallbackModule.classifyFallbackError(message), "none", `${label} must not advance the fallback chain`);
  }
  const unavailable = describeGatewayHttpError(new GatewayError("The Gateway is temporarily unavailable.", { code: "unavailable", status: 503 }), context);
  assert.equal(classifyGatewayFallback(messageOf(unavailable)), "alternative", "a pre-accept dependency refusal may try an authorized alternative");
  assert.equal(fallbackModule.classifyFallbackError(messageOf(unavailable)), "fallback");
  const streamFailure = describeGatewayStreamFailure({ code: "incomplete_response", detail: "the responses stream ended before its terminal event", phase: "incomplete", status: 200, context });
  assert.equal(classifyGatewayFallback(messageOf(streamFailure)), "terminal", "a post-content failure never switches model");
  const cancelledStream = describeGatewayCancellation("user", "stream", context);
  assert.equal(classifyGatewayFallback(messageOf(cancelledStream)), "terminal");
  const localDenial = describeGatewayLocalDenial("authentication", "Gateway has no active profile; run /gateway login.", context, "reauthenticate");
  assert.equal(classifyGatewayFallback(messageOf(localDenial)), "terminal");
  assert.equal(classifyGatewayFallback({ provider: "gateway", stopReason: "error", errorMessage: "Gateway rejected the request." }), "terminal", "a gateway message without diagnostics is terminal");
  assert.equal(classifyGatewayFallback({ provider: "openai", stopReason: "error", errorMessage: "429 rate limit" }), "none", "direct errors keep the original fallback classifier");
  assert.equal(classifyGatewayFallback(undefined), "none");
}

console.log("gateway subagents smoke: gateway access chain");
{
  const gatewayModels = [
    { id: "openai/responses/route-resp-a", provider: "gateway", api: "openai-responses", name: "A", contextWindow: 1000, maxTokens: 100 },
    { id: "openai/responses/route-resp-b", provider: "gateway", api: "openai-responses", name: "B", contextWindow: 1000, maxTokens: 100 },
    { id: "fallback/virtual", provider: "gateway", api: "pi-virtual", name: "V" },
    { id: "gpt-6-luna", provider: "openai", api: "openai-responses", name: "Direct" },
  ];
  const registry = (configured) => ({
    getAll: () => gatewayModels,
    find: (provider, id) => gatewayModels.find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => configured.has(model.provider),
  });
  const saved = process.env.PI_GATEWAY_URL;
  delete process.env.PI_GATEWAY_URL;
  try {
    assert.equal(gatewayModeConfigured(), false);
    assert.deepEqual(gatewayAuthorizedModels(registry(new Set(["gateway"]))).map((model) => model.id), ["openai/responses/route-resp-a", "openai/responses/route-resp-b"], "virtual entries are filtered at dispatch time");
    assert.equal(gatewayAccessActive(registry(new Set(["gateway"]))), true);
    assert.equal(gatewayAccessActive(registry(new Set(["openai"]))), false, "gateway models without authorization stay inactive");
    assert.deepEqual(gatewayFallbackChain(registry(new Set(["gateway"]))), [
      { provider: "gateway", model: "openai/responses/route-resp-a", level: "inherit" },
      { provider: "gateway", model: "openai/responses/route-resp-b", level: "inherit" },
    ]);
    assert.equal(gatewayAccessBlockedMessage("detail").includes("Direct providers stay unused"), true);
    assert.equal(gatewayAccessActive(registry(new Set()), undefined, true), true, "a durable Gateway policy keeps fallback in Gateway mode without catalog or authorization");
    assert.equal(gatewayAccessActive(undefined, {}, true), true, "a durable Gateway policy blocks without a registry");
    assert.equal(gatewayAccessActive(registry(new Set()), {}, false), false, "users without Gateway policy or configuration stay direct");
    process.env.PI_GATEWAY_URL = ORIGIN;
    assert.equal(gatewayModeConfigured(), true);
    assert.equal(gatewayAccessActive(registry(new Set())), true, "a configured corporate origin activates gateway fallback even without credentials");
    assert.equal(gatewayAccessActive(undefined), true);
  } finally {
    if (saved === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = saved;
  }
}

console.log("gateway subagents smoke: authenticated delegation grants");
{
  const parentId = "grant-parent-1";
  const parentRaw = JSON.stringify({ origin: ORIGIN, account: ACCOUNT });
  const generation = gatewayProfileReferenceGeneration(parentRaw);
  assert.match(generation, /^[a-f0-9]{64}$/);
  assert.notEqual(gatewayProfileReferenceGeneration(JSON.stringify({ origin: ORIGIN, account: "c".repeat(64) })), generation, "a rewritten reference changes the profile generation");
  const issued = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  const token = issued.token;
  assert.equal(isValidDelegationToken(token), true);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(issued.grantId, hashDelegationToken(token));
  assert.equal(issued.grant.tokenHash, hashDelegationToken(token));
  assert.equal(issued.grant.parentSessionId, parentId);
  assert.equal(issued.grant.parentGeneration, generation);
  assert.equal(issued.grant.revokedAt, null);
  assert.deepEqual(issued.grant.reference, { origin: ORIGIN, account: ACCOUNT });
  const dir = gatewayDelegationsDir();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "the delegation directory is private");
  assert.equal(fs.statSync(path.join(dir, "..")).mode & 0o777, 0o700, "the gateway directory is private");
  const file = path.join(dir, `${issued.grantId}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the grant file is private");
  const rawFile = fs.readFileSync(file, "utf8");
  assert.equal(rawFile.includes(token), false, "the grant file never stores the token");
  assert.deepEqual(Object.keys(JSON.parse(rawFile)).sort(), ["createdAt", "expiresAt", "parentGeneration", "parentHost", "parentPid", "parentSessionId", "reference", "revokedAt", "tokenHash", "version"]);
  assert.equal(issued.grant.parentPid, process.pid);
  assert.equal(issued.grant.parentHost, hostname());
  assert.equal(issued.grant.expiresAt, issued.grant.createdAt + gatewayDelegationTtlMs());
  assert.equal(validateDelegationGrant(issued.grant), undefined, "a live parent grant is valid");
  assert.equal(validateDelegationGrant({ ...issued.grant, expiresAt: issued.grant.createdAt + 1_000 }, issued.grant.createdAt + 1_001), "expired", "a grant without a recent heartbeat fails closed");
  assert.equal(validateDelegationGrant({ ...issued.grant, parentHost: "other-host" }), "parent-unverifiable", "an unverifiable parent host fails closed");
  assert.equal(validateDelegationGrant({ ...issued.grant, revokedAt: Date.now() }), "revoked");
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(validateDelegationGrant({ ...issued.grant, parentPid: dead.pid }), "parent-gone", "a dead parent process fails closed");
  assert.ok(gatewayDelegationHeartbeatMs() < gatewayDelegationTtlMs(), "the heartbeat renews a short lifetime");
  const renewTarget = issueDelegationGrant({ parentSessionId: "grant-parent-3", reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation, now: 1_000 });
  const renewed = renewDelegationGrantsForParent("grant-parent-3", undefined, 2_000);
  assert.equal(renewed, 1);
  const afterRenew = readDelegationGrant(renewTarget.token);
  assert.equal(afterRenew?.expiresAt, 2_000 + gatewayDelegationTtlMs(), "the live parent extends the grant lifetime");
  assert.equal(afterRenew?.createdAt, 1_000, "renewal preserves the creation time");
  const expiredTarget = issueDelegationGrant({ parentSessionId: "grant-parent-4", reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation, now: 1_000 });
  const expiredAt = readDelegationGrant(expiredTarget.token)?.expiresAt;
  assert.equal(renewDelegationGrantsForParent("grant-parent-4", undefined, expiredAt + 1), 0, "an expired grant is never resurrected by the heartbeat");
  assert.equal(readDelegationGrant(expiredTarget.token)?.expiresAt, expiredAt, "an expired grant keeps its expiry after a late heartbeat");
  assert.equal(validateDelegationGrant(readDelegationGrant(expiredTarget.token), expiredAt + 1), "expired");
  assert.equal(renewDelegationGrantsForParent("grant-parent-4", undefined, expiredAt - 1), 0, "a grant inside the clock slack is not renewed");
  const reissued = issueDelegationGrant({ parentSessionId: "grant-parent-4", reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  assert.equal(renewDelegationGrantsForParent("grant-parent-4"), 1, "an explicit reissuance produces the only renewable grant");
  assert.equal(validateDelegationGrant(readDelegationGrant(reissued.token)), undefined, "a reissued grant is valid again after expiry");
  assert.equal(validateDelegationGrant(readDelegationGrant(expiredTarget.token), Date.now()), "expired", "the expired token stays dead after a reissuance");
  revokeDelegationGrantsForParent("grant-parent-4");
  revokeDelegationGrantsForParent("grant-parent-3");
  assert.equal(renewDelegationGrantsForParent("grant-parent-3", undefined, 3_000), 0, "a revoked grant is never renewed");
  assert.deepEqual(readDelegationGrant(token), issued.grant);
  assert.equal(readDelegationGrant("0".repeat(64)), undefined, "an unknown token resolves no grant");
  assert.equal(readDelegationGrant("../escape"), undefined);
  assert.equal(readDelegationGrant(token.toUpperCase()), undefined);
  assert.equal(readDelegationGrant(undefined), undefined);
  assert.equal(isValidDelegationToken("short"), false);
  assert.throws(() => issueDelegationGrant({ parentSessionId: "../evil", reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation }), /valid parent session identity/);
  assert.throws(() => issueDelegationGrant({ parentSessionId: parentId, reference: { origin: "not a url", account: ACCOUNT }, parentGeneration: generation }), /valid holder vault reference/);
  assert.throws(() => issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: "nope" }), /parent generation digest/);

  const malformedFile = path.join(dir, `${hashDelegationToken("a".repeat(64))}.json`);
  fs.writeFileSync(malformedFile, "{not json");
  assert.equal(readDelegationGrant("a".repeat(64)), undefined, "a malformed grant resolves nothing");
  const mismatch = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  const mismatchFile = path.join(dir, `${mismatch.grantId}.json`);
  const mismatchParsed = JSON.parse(fs.readFileSync(mismatchFile, "utf8"));
  fs.writeFileSync(mismatchFile, JSON.stringify({ ...mismatchParsed, tokenHash: hashDelegationToken("f".repeat(64)) }));
  assert.equal(readDelegationGrant(mismatch.token), undefined, "a grant whose hash does not match its token is rejected");
  const linkTarget = path.join(sandbox, "home", "foreign-grant.json");
  fs.writeFileSync(linkTarget, JSON.stringify(mismatchParsed));
  const linked = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  const linkedFile = path.join(dir, `${linked.grantId}.json`);
  fs.rmSync(linkedFile);
  if (trySymlinkFile(linkTarget, linkedFile, "symlinked grant escape")) {
    assert.equal(readDelegationGrant(linked.token), undefined, "a symlinked grant outside the private directory is rejected");
  }

  const second = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  const other = issueDelegationGrant({ parentSessionId: "grant-parent-2", reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
  assert.equal(revokeDelegationGrantsForParent(parentId) >= 2, true, "revocation rewrites the unrevoked grants of that parent");
  const revoked = readDelegationGrant(second.token);
  assert.equal(typeof revoked?.revokedAt, "number", "revocation is durable on the grant");
  assert.equal(revokeDelegationGrantsForParent(parentId), 0, "revocation is idempotent");
  assert.equal(readDelegationGrant(other.token)?.revokedAt, null, "another parent keeps its grant");
  assert.equal(revokeDelegationGrantsForParent("../evil"), 0);
}

console.log("gateway subagents smoke: durable gateway session policy");
{
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const agentDir = path.join(sandbox, "policy-agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const sessionId = "policy-session-1";
    assert.equal(readGatewaySessionPolicy(sessionId), false);
    assert.equal(writeGatewaySessionPolicy(sessionId), true);
    assert.equal(readGatewaySessionPolicy(sessionId), true, "policy persists without the catalog or credential");
    const dir = gatewayPolicyDir();
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "the policy directory is private");
    const policyFile = path.join(dir, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
    assert.equal(fs.statSync(policyFile).mode & 0o777, 0o600, "the policy file is private");
    assert.equal(fs.readdirSync(dir).some((name) => name.includes(sessionId)), false, "the policy file name hashes the session identity");
    assert.equal(writeGatewaySessionPolicy("../evil"), false);
    const parentFile = path.join(agentDir, "sessions", "--project--", "2026-01-01T00-00-00-000Z_policy-parent.jsonl");
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    fs.writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "policy-parent", timestamp: "2026-01-01T00:00:00.000Z", cwd: agentDir })}\n`);
    assert.equal(gatewayPolicyActive("policy-child", parentFile), false);
    assert.equal(writeGatewaySessionPolicy("policy-parent"), true);
    assert.equal(gatewayPolicyActive("policy-child", parentFile), true, "a child inherits the durable policy of its validated parent chain");
    assert.equal(gatewayPolicyActive("policy-other", path.join(agentDir, "sessions", "forged.jsonl")), false);
    assert.equal(gatewayPolicyForContext({ sessionManager: { getSessionId: () => "policy-child", getHeader: () => ({ parentSession: parentFile }) } }), true);
    assert.equal(gatewayPolicyForContext({ sessionManager: { getSessionId: () => "never-configured", getHeader: () => null } }), false);
    assert.equal(gatewayPolicyForContext({}), false);
    clearGatewaySessionPolicy(sessionId);
    assert.equal(readGatewaySessionPolicy(sessionId), false);
    clearGatewaySessionPolicy(sessionId);
  } finally {
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
  }
}

console.log("gateway subagents smoke: authenticated delegated profile and revocation");
{
  const savedToken = process.env[GATEWAY_DELEGATION_ENV];
  delete process.env[GATEWAY_DELEGATION_ENV];
  const seedVaultStore = () => {
    const entries = new Map();
    const calls = [];
    return {
      entries, calls,
      async read(service, account) { calls.push(["read", service, account]); return entries.get(`${service}:${account}`); },
      async write(service, account, value) { entries.set(`${service}:${account}`, value); },
      async remove(service, account) { calls.push(["remove", service, account]); entries.delete(`${service}:${account}`); },
    };
  };
  const makeExtension = (vault) => {
    const handlers = new Map();
    const providers = new Map();
    const api = {
      registerCommand(name, command) { handlers.set(`command:${name}`, command); },
      on(name, handler) { handlers.set(`event:${name}`, handler); },
      registerProvider(nameOrProvider, config) {
        const provider = typeof nameOrProvider === "string" ? { id: nameOrProvider, config } : nameOrProvider;
        providers.set(provider.id, provider);
      },
    };
    createGatewayExtension({ vault, fetchImpl: async () => { throw new Error("synthetic unit test refuses network"); } })(api);
    return { handlers, providers };
  };
  const contextFor = (sessionId, header) => {
    const notices = [];
    return {
      notices, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => sessionId, getHeader: () => header },
      ui: { notify(message, type) { notices.push({ message, type }); } },
    };
  };
  const parentId = "deleg-parent-a";
  const parentRaw = JSON.stringify({ origin: ORIGIN, account: ACCOUNT });
  const generation = gatewayProfileReferenceGeneration(parentRaw);
  const vault = seedVaultStore();
  vault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw);
  vault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);

  process.env[GATEWAY_DELEGATION_ENV] = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation }).token;
  try {
    const child = makeExtension(vault);
    child.handlers.get("event:session_start")({}, contextFor("deleg-child-a", {}));
    const resolved = await child.providers.get("gateway").auth.apiKey.resolve();
    assert.equal(resolved?.auth.apiKey, TOKEN, "the delegated child resolves the holder credential from its authenticated grant");
    assert.equal(resolved?.auth.apiKey !== undefined && resolved.auth.baseUrl, ORIGIN);
    assert.equal(resolved?.env?.PI_GATEWAY_PROFILE, ACCOUNT);
    assert.equal(resolved?.env?.PI_GATEWAY_ORIGIN, ORIGIN);
    assert.equal(readGatewaySessionPolicy("deleg-child-a"), true, "delegated establishment marks the durable Gateway policy");
    assert.equal(child.notices === undefined, true);

    delete process.env[GATEWAY_DELEGATION_ENV];
    const forged = makeExtension(vault);
    const forgedParent = seedSession("forged-parent");
    forged.handlers.get("event:session_start")({}, contextFor("forged-child", { parentSession: forgedParent }));
    assert.equal(await forged.providers.get("gateway").auth.apiKey.resolve(), undefined, "a session header pointing at another session resolves no credential without a delegation token");
    assert.equal(readGatewaySessionPolicy("forged-child"), false, "a session without Gateway policy stays direct");
  } finally {
    if (savedToken === undefined) delete process.env[GATEWAY_DELEGATION_ENV];
    else process.env[GATEWAY_DELEGATION_ENV] = savedToken;
  }

  process.env[GATEWAY_DELEGATION_ENV] = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation }).token;
  try {
    const child = makeExtension(vault);
    child.handlers.get("event:session_start")({}, contextFor("deleg-child-revoked", {}));
    assert.equal((await child.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN);
    revokeDelegationGrantsForParent(parentId);
    await assert.rejects(async () => child.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a revoked grant resolves no credential on the next use");

    const changedRef = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
    process.env[GATEWAY_DELEGATION_ENV] = changedRef.token;
    vault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, JSON.stringify({ origin: ORIGIN, account: "c".repeat(64) }));
    const switched = makeExtension(vault);
    switched.handlers.get("event:session_start")({}, contextFor("deleg-child-switched", {}));
    await assert.rejects(async () => switched.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a changed parent reference invalidates the delegation");

    vault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw);
    const wrongGeneration = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: "d".repeat(64) });
    process.env[GATEWAY_DELEGATION_ENV] = wrongGeneration.token;
    const stale = makeExtension(vault);
    stale.handlers.get("event:session_start")({}, contextFor("deleg-child-stale", {}));
    await assert.rejects(async () => stale.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a stale parent generation invalidates the delegation");

    const logoutGrant = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
    process.env[GATEWAY_DELEGATION_ENV] = logoutGrant.token;
    const loggingOut = makeExtension(vault);
    const logoutCtx = contextFor("deleg-child-logout", {});
    loggingOut.handlers.get("event:session_start")({}, logoutCtx);
    assert.equal((await loggingOut.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN);
    await loggingOut.handlers.get("command:gateway").handler("logout", contextFor("deleg-child-logout", {}));
    assert.equal(vault.entries.get(`pi.gateway.device.v1:credential:${ACCOUNT}`), TOKEN, "a delegated logout never removes the holder credential");
    assert.equal(vault.entries.has(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`), true);
    assert.equal(readGatewaySessionPolicy("deleg-child-logout"), false, "explicit logout clears the delegated session policy");
    await assert.rejects(async () => loggingOut.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "logout clears the delegated session");
    assert.equal(vault.calls.filter(([kind]) => kind === "remove").length, 0, "a delegated logout performs no vault removal");
  } finally {
    if (savedToken === undefined) delete process.env[GATEWAY_DELEGATION_ENV];
    else process.env[GATEWAY_DELEGATION_ENV] = savedToken;
  }

  delete process.env[GATEWAY_DELEGATION_ENV];
  try {
    const parentVault = seedVaultStore();
    parentVault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw);
    parentVault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
    const parent = makeExtension(parentVault);
    parent.handlers.get("event:session_start")({}, contextFor(parentId, {}));
    assert.equal((await parent.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN);
    assert.equal(readGatewaySessionPolicy(parentId), true, "an established holder profile marks the durable Gateway policy");
    const brokered = await requestGatewayDelegationToken(parentId);
    assert.match(brokered?.token ?? "", /^[a-f0-9]{64}$/);
    assert.equal(readDelegationGrant(brokered.token)?.parentSessionId, parentId);
    assert.equal(readDelegationGrant(brokered.token)?.parentGeneration, generation);
    assert.equal(await requestGatewayDelegationToken("unknown-session"), undefined);

    process.env[GATEWAY_DELEGATION_ENV] = brokered.token;
    const delegated = makeExtension(parentVault);
    delegated.handlers.get("event:session_start")({}, contextFor("deleg-child-brokered", {}));
    assert.equal((await delegated.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN, "a brokered grant authenticates the delegated child");

    await parent.handlers.get("command:gateway").handler("logout", contextFor(parentId, {}));
    assert.equal(typeof readDelegationGrant(brokered.token)?.revokedAt, "number", "parent logout revokes every grant of that parent durably");
    assert.equal(readGatewaySessionPolicy(parentId), false, "explicit parent logout clears its durable policy");
    assert.equal(parentVault.entries.get(`pi.gateway.device.v1:credential:${ACCOUNT}`), undefined);
    await assert.rejects(async () => delegated.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "the delegated child loses access after the parent logout");
    assert.equal(await requestGatewayDelegationToken(parentId), undefined, "a logged-out parent issues no new delegation");
  } finally {
    if (savedToken === undefined) delete process.env[GATEWAY_DELEGATION_ENV];
    else process.env[GATEWAY_DELEGATION_ENV] = savedToken;
  }
}

console.log("gateway subagents smoke: delegation gives no inherited capability and fails closed after the vault awaits");
{
  const savedToken = process.env[GATEWAY_DELEGATION_ENV];
  const savedTtl = process.env.PI_GATEWAY_DELEGATION_TTL_MS;
  const savedHeartbeat = process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS;
  delete process.env[GATEWAY_DELEGATION_ENV];
  const seedVaultStore = () => {
    const entries = new Map();
    return {
      entries,
      async read(service, account) { return entries.get(`${service}:${account}`); },
      async write(service, account, value) { entries.set(`${service}:${account}`, value); },
      async remove(service, account) { entries.delete(`${service}:${account}`); },
    };
  };
  const makeExtension = (vault) => {
    const handlers = new Map();
    const providers = new Map();
    const api = {
      registerCommand(name, command) { handlers.set(`command:${name}`, command); },
      on(name, handler) { handlers.set(`event:${name}`, handler); },
      registerProvider(nameOrProvider, config) {
        const provider = typeof nameOrProvider === "string" ? { id: nameOrProvider, config } : nameOrProvider;
        providers.set(provider.id, provider);
      },
    };
    createGatewayExtension({ vault, fetchImpl: async () => { throw new Error("synthetic unit test refuses network"); } })(api);
    return { handlers, providers };
  };
  const contextFor = (sessionId, header) => {
    const notices = [];
    return {
      notices, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => sessionId, getHeader: () => header },
      ui: { notify(message, type) { notices.push({ message, type }); } },
    };
  };
  const parentId = "deleg-parent-cap";
  const parentRaw = JSON.stringify({ origin: ORIGIN, account: ACCOUNT });
  const generation = gatewayProfileReferenceGeneration(parentRaw);
  try {
    const vault = seedVaultStore();
    vault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw);
    vault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
    const issued = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });

    process.env[GATEWAY_DELEGATION_ENV] = issued.token;
    const child = makeExtension(vault);
    child.handlers.get("event:session_start")({}, contextFor("deleg-child-cap", {}));
    assert.equal(process.env[GATEWAY_DELEGATION_ENV], undefined, "the delegation token is removed from process.env after capture");
    assert.equal((await child.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN, "the captured token still authenticates the child");

    process.env[GATEWAY_DELEGATION_ENV] = issued.token;
    const forgedHost = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation, parentHost: "other-host" });
    process.env[GATEWAY_DELEGATION_ENV] = forgedHost.token;
    const foreignHost = makeExtension(vault);
    foreignHost.handlers.get("event:session_start")({}, contextFor("deleg-child-foreign", {}));
    await assert.rejects(async () => foreignHost.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "an unverifiable parent host fails closed");

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    const deadParent = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation, parentPid: deadPid });
    process.env[GATEWAY_DELEGATION_ENV] = deadParent.token;
    const deadChild = makeExtension(vault);
    deadChild.handlers.get("event:session_start")({}, contextFor("deleg-child-deadpid", {}));
    await assert.rejects(async () => deadChild.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a dead parent process fails closed");

    const expired = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation, now: Date.now() - 2 * gatewayDelegationTtlMs() });
    process.env[GATEWAY_DELEGATION_ENV] = expired.token;
    const expiredChild = makeExtension(vault);
    expiredChild.handlers.get("event:session_start")({}, contextFor("deleg-child-expired", {}));
    await assert.rejects(async () => expiredChild.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a grant without a recent parent heartbeat fails closed");
    delete process.env[GATEWAY_DELEGATION_ENV];

    const injected = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation });
    const injectingVault = seedVaultStore();
    injectingVault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw);
    injectingVault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
    const baseRead = injectingVault.read.bind(injectingVault);
    injectingVault.read = async (service, account) => {
      const value = await baseRead(service, account);
      if (account.startsWith("credential:")) revokeDelegationGrantsForParent(parentId);
      return value;
    };
    process.env[GATEWAY_DELEGATION_ENV] = injected.token;
    const racing = makeExtension(injectingVault);
    racing.handlers.get("event:session_start")({}, contextFor("deleg-child-racing", {}));
    await assert.rejects(async () => racing.providers.get("gateway").auth.apiKey.resolve(), /Gateway delegation for this session is no longer valid/, "a revocation injected between the vault awaits discards the read credential");
    delete process.env[GATEWAY_DELEGATION_ENV];

    process.env.PI_GATEWAY_DELEGATION_TTL_MS = "80";
    process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS = "25";
    const parentVault = seedVaultStore();
    parentVault.entries.set(`pi.gateway.device.v1:${gatewayProfileAccount("deleg-parent-hb")}`, parentRaw);
    parentVault.entries.set(`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN);
    const parent = makeExtension(parentVault);
    parent.handlers.get("event:session_start")({}, contextFor("deleg-parent-hb", {}));
    assert.equal((await parent.providers.get("gateway").auth.apiKey.resolve())?.auth.apiKey, TOKEN);
    const brokered = await requestGatewayDelegationToken("deleg-parent-hb");
    const firstExpiry = readDelegationGrant(brokered.token)?.expiresAt;
    await new Promise((resolve) => setTimeout(resolve, 160));
    const renewed = readDelegationGrant(brokered.token);
    assert.ok(renewed && firstExpiry !== undefined && renewed.expiresAt > firstExpiry, "the live parent heartbeat renews the grant lifetime");
    assert.equal(renewed?.revokedAt, null);
    parent.handlers.get("event:session_shutdown")();
    assert.equal(typeof readDelegationGrant(brokered.token)?.revokedAt, "number", "an ordered parent shutdown revokes every grant");
    delete process.env.PI_GATEWAY_DELEGATION_TTL_MS;
    delete process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS;
    assert.equal(readGatewaySessionPolicy("deleg-parent-hb"), true, "an ordered shutdown keeps the durable Gateway policy");
  } finally {
    delete process.env.PI_GATEWAY_DELEGATION_TTL_MS;
    delete process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS;
    if (savedToken === undefined) delete process.env[GATEWAY_DELEGATION_ENV];
    else process.env[GATEWAY_DELEGATION_ENV] = savedToken;
    if (savedTtl === undefined) delete process.env.PI_GATEWAY_DELEGATION_TTL_MS;
    else process.env.PI_GATEWAY_DELEGATION_TTL_MS = savedTtl;
    if (savedHeartbeat === undefined) delete process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS;
    else process.env.PI_GATEWAY_DELEGATION_HEARTBEAT_MS = savedHeartbeat;
  }
}

console.log("gateway subagents smoke: fallback router links subagents to the holder access");
{
  const thinkingMap = { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  const routeA = "openai/responses/route-resp-a";
  const routeB = "openai/responses/route-resp-b";
  const gatewayA = { provider: "gateway", id: routeA, api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap };
  const gatewayB = { provider: "gateway", id: routeB, api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap };
  const directModels = [
    { provider: "openai-codex", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "openai", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "refuseless", id: "deepseek-v4.1-flash-1214", api: "openai-completions", reasoning: true, thinkingLevelMap: thinkingMap },
  ];
  const state = { gatewayModels: [gatewayA, gatewayB], configured: new Set(["gateway", "openai-codex", "openai", "refuseless"]), refresh: async () => undefined };
  const registry = {
    getAll: () => [...state.gatewayModels, ...directModels],
    find: (provider, id) => [...state.gatewayModels, ...directModels].find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => state.configured.has(model.provider),
    refresh: async () => { await state.refresh(); },
  };
  const virtualModels = new Map();
  const handlers = new Map();
  const appended = [];
  const published = [];
  const pi = {
    registerVirtualModel(model) { virtualModels.set(`${model.provider}/${model.id}`, model); },
    on(name, handler) { handlers.set(name, handler); },
    appendEntry(type, data) { appended.push({ type: "custom", customType: type, data }); },
    events: { emit(channel, data) { published.push({ channel, data }); } },
  };
  fallbackModule.default(pi);
  const settle = handlers.get("agent_before_settle");
  const diagnosticMessage = (details, extra = {}) => ({
    provider: "gateway", stopReason: "error", errorMessage: "Gateway failure [detail]. No automatic retry; billing and quota are unchanged by this rejected request.",
    diagnostics: [{ type: "gateway_inference_error", timestamp: 1, details: { phase: "pre-stream", code: "unavailable", retryable: false, ambiguous: false, recovery: { retryable: false, automatic: false, decision: "manual-retry", reason: "synthetic" }, ...details } }],
    ...extra,
  });
  const alternative = diagnosticMessage({ code: "unavailable", phase: "pre-stream", ambiguous: false });
  const budget = diagnosticMessage({ code: "budget_exhausted", phase: "pre-stream", ambiguous: false, status: 429 });
  const postContent = diagnosticMessage({ code: "incomplete_response", phase: "incomplete", ambiguous: true });
  const savedGatewayUrl = process.env.PI_GATEWAY_URL;
  process.env.PI_GATEWAY_URL = ORIGIN;
  try {
    const luna = virtualModels.get("fallback/luna");
    const request = { model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
    const first = await luna.route(request, { modelRegistry: registry });
    assert.equal(first.model.provider, "gateway", "gateway access routes the child chain to the authorized catalog");
    assert.equal(first.model.id, routeA);
    assert.equal(first.thinkingLevel, "high");
    assert.deepEqual(first.state, { step: 0, runId: first.state.runId });
    assert.deepEqual(published.at(-1), { channel: "model-fallback:routed", data: { provider: "gateway", modelId: routeA } });
    assert.deepEqual(Object.keys(published.at(-1).data).sort(), ["modelId", "provider"], "only provider and model id travel on the routed event");

    const continuation = await luna.route({ ...request, reason: "continuation", state: first.state }, { modelRegistry: registry });
    assert.equal(continuation.model.id, routeA, "continuation keeps the authorized route");

    const budgetRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: budget } }, { modelRegistry: registry });
    assert.equal(budgetRetry.model.id, routeA, "a budget refusal never advances the chain");
    assert.equal(fallbackModule.classifyFallbackError(budget), "none");

    const terminalRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: diagnosticMessage({ code: "unauthorized", phase: "pre-stream", ambiguous: false, status: 401 }) } }, { modelRegistry: registry });
    assert.equal(terminalRetry.model.id, routeA, "a credential refusal never advances the chain");

    const alternativeRetry = await luna.route({ ...request, reason: "retry", state: first.state, failed: { model: gatewayA, message: alternative } }, { modelRegistry: registry });
    assert.equal(alternativeRetry.model.id, routeB, "a pre-accept dependency refusal may use the next authorized route");
    assert.equal(alternativeRetry.state.step, 1);

    const stateEntry = (step) => ({ type: "custom", customType: "pi.virtual-model-state", data: { provider: "fallback", modelId: "luna", state: { step, runId: "run-1" } } });
    const branchWith = (assistant, step = 0) => [stateEntry(step), { type: "message", message: { role: "assistant", ...assistant } }];
    const settleContext = (branch) => ({ model: { provider: "fallback", id: "luna" }, modelRegistry: registry, sessionManager: { getBranch: () => branch } });

    const before = appended.length;
    assert.deepEqual(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeA, ...alternative }))), { continue: true }, "a safe alternative advances after the refusal settles");
    const advanced = appended.slice(before).find((entry) => entry.customType === "pi.virtual-model-state");
    assert.equal(advanced.data.state.step, 1, "the ledger state indexes the gateway chain");
    for (const terminal of [budget, postContent, diagnosticMessage({ code: "forbidden", phase: "pre-stream", ambiguous: false, status: 403 })]) {
      assert.equal(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeA, ...terminal }))), undefined, `terminal gateway failure ${terminal.diagnostics[0].details.code} must not advance`);
    }
    assert.equal(settle({ outcome: "error", context: {} }, settleContext(branchWith({ model: routeB, ...alternative }, 1))), undefined, "the last authorized route never advances");
    assert.equal(settle({ outcome: "error", context: {} }, settleContext([...branchWith({ model: routeA, ...alternative }), ...appended.slice(before)])), undefined, "a step advances at most once per run");
    assert.equal(settle({ outcome: "error", context: {} }, { model: { provider: "gateway", id: routeA }, modelRegistry: registry, sessionManager: { getBranch: () => [] } }), undefined, "a direct gateway selection is not a virtual chain");
  } finally {
    if (savedGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = savedGatewayUrl;
  }
}

console.log("gateway subagents smoke: corporate failures block without selecting a direct default");
{
  const virtualModels = new Map();
  const handlers = new Map();
  const pi = {
    registerVirtualModel(model) { virtualModels.set(`${model.provider}/${model.id}`, model); },
    on(name, handler) { handlers.set(name, handler); },
    appendEntry() {},
    events: { emit() {} },
  };
  fallbackModule.default(pi);
  const thinkingMap = { off: null, low: "low", medium: "medium", high: "high" };
  const directModels = [
    { provider: "openai-codex", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    { provider: "openai", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
  ];
  const state = { gatewayModels: [], configured: new Set(["openai-codex", "openai"]), refreshCalls: 0 };
  const registry = {
    getAll: () => [...state.gatewayModels, ...directModels],
    find: (provider, id) => [...state.gatewayModels, ...directModels].find((model) => model.provider === provider && model.id === id),
    hasConfiguredAuth: (model) => state.configured.has(model.provider),
    refresh: async () => { state.refreshCalls += 1; },
  };
  const savedGatewayUrl = process.env.PI_GATEWAY_URL;
  try {
    process.env.PI_GATEWAY_URL = ORIGIN;
    const luna = virtualModels.get("fallback/luna");
    const request = { model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
    await assert.rejects(async () => await luna.route(request, { modelRegistry: registry }), (error) => {
      assert.match(error.message, /Gateway access is configured/);
      assert.match(error.message, /Direct providers stay unused/);
      assert.equal(fallbackModule.classifyFallbackError({ stopReason: "error", errorMessage: error.message }), "none", "the blocked message never advances the chain");
      return true;
    }, "an isolated corporate worker without a gateway route fails clearly");
    assert.equal(state.refreshCalls, 1, "the router refreshes the authorized catalog before giving up");

    state.gatewayModels = [{ provider: "gateway", id: "openai/responses/route-resp-a", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap }];
    state.configured = new Set(["openai-codex", "openai"]);
    await assert.rejects(async () => await luna.route(request, { modelRegistry: registry }), /Gateway access is configured/, "an unauthorized gateway catalog blocks instead of selecting a direct account");

    state.configured = new Set(["gateway", "openai-codex", "openai"]);
    const routed = await luna.route(request, { modelRegistry: registry });
    assert.equal(routed.model.provider, "gateway");
    assert.equal(routed.model.id, "openai/responses/route-resp-a");

    delete process.env.PI_GATEWAY_URL;
    state.gatewayModels = [];
    state.configured = new Set(["openai-codex", "openai"]);
    const direct = await luna.route(request, { modelRegistry: registry });
    assert.equal(direct.model.provider, "openai-codex", "direct PI outside corporate mode keeps the original chain");
    assert.equal(direct.model.id, "gpt-6-luna");
  } finally {
    if (savedGatewayUrl === undefined) delete process.env.PI_GATEWAY_URL;
    else process.env.PI_GATEWAY_URL = savedGatewayUrl;
  }
}

console.log("gateway subagents smoke: durable gateway policy fails closed without catalog or credential");
{
  const savedEnv = process.env.PI_GATEWAY_URL;
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_GATEWAY_URL;
  const agentDir = path.join(sandbox, "fallback-policy-agent");
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const sessionId = "policy-fallback-session";
    writeGatewaySessionPolicy(sessionId);
    const thinkingMap = { off: null, low: "low", medium: "medium", high: "high" };
    const directModels = [
      { provider: "openai-codex", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
      { provider: "openai", id: "gpt-6-luna", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap },
    ];
    const state = { gatewayModels: [], configured: new Set(["openai-codex", "openai"]), refreshCalls: 0 };
    const registry = {
      getAll: () => [...state.gatewayModels, ...directModels],
      find: (provider, id) => [...state.gatewayModels, ...directModels].find((model) => model.provider === provider && model.id === id),
      hasConfiguredAuth: (model) => state.configured.has(model.provider),
      refresh: async () => { state.refreshCalls += 1; },
    };
    const virtualModels = new Map();
    const pi = { registerVirtualModel(model) { virtualModels.set(`${model.provider}/${model.id}`, model); }, on() {}, appendEntry() {}, events: { emit() {} } };
    fallbackModule.default(pi);
    const luna = virtualModels.get("fallback/luna");
    const request = { model: { provider: "fallback", id: "luna" }, thinkingLevel: "high", messages: [{ role: "user", id: "u1" }], reason: "user" };
    const policyCtx = { modelRegistry: registry, sessionManager: { getSessionId: () => sessionId, getHeader: () => null } };
    await assert.rejects(async () => await luna.route(request, policyCtx), (error) => {
      assert.match(error.message, /Gateway access is configured/);
      assert.match(error.message, /Direct providers stay unused/);
      assert.equal(fallbackModule.classifyFallbackError({ stopReason: "error", errorMessage: error.message }), "none");
      return true;
    }, "a durable Gateway policy blocks the fallback while the catalog is empty");
    assert.equal(state.refreshCalls, 1, "the blocked fallback attempted only the authorized refresh");
    const directCtx = { modelRegistry: registry, sessionManager: { getSessionId: () => "never-configured-session", getHeader: () => null } };
    const direct = await luna.route(request, directCtx);
    assert.equal(direct.model.provider, "openai-codex", "a session without Gateway policy keeps the original direct chain");
    const parentFile = path.join(agentDir, "sessions", "--p--", "2026-01-01T00-00-00-000Z_policy-fallback-session.jsonl");
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    fs.writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "policy-fallback-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: agentDir })}\n`);
    const childCtx = { modelRegistry: registry, sessionManager: { getSessionId: () => "policy-fallback-child", getHeader: () => ({ parentSession: parentFile }) } };
    await assert.rejects(async () => await luna.route(request, childCtx), /Gateway access is configured/, "an in-process child inherits the fail-closed policy");
    state.gatewayModels = [{ provider: "gateway", id: "openai/responses/route-resp-a", api: "openai-responses", reasoning: true, thinkingLevelMap: thinkingMap }];
    state.configured = new Set(["gateway", "openai-codex", "openai"]);
    const routed = await luna.route(request, policyCtx);
    assert.equal(routed.model.provider, "gateway", "the policy continues routing through authorized Gateway routes once available");
  } finally {
    if (savedEnv === undefined) delete process.env.PI_GATEWAY_URL; else process.env.PI_GATEWAY_URL = savedEnv;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgent;
  }
}

console.log("gateway subagents smoke: point-of-use revalidation blocks the request before it is mounted");
{
  const { createGatewayProvider } = await jiti.import(path.join(repoRoot, "extensions/gateway/provider.ts"));
  const { GatewayCatalogStore, projectGatewayCatalog } = await jiti.import(path.join(repoRoot, "extensions/gateway/catalog.ts"));
  const { createGatewayInferenceLedger } = await jiti.import(path.join(repoRoot, "extensions/gateway/inference.ts"));
  const route = {
    route_id: "route-resp-a", provider: "openai", model: "gpt-6.3-astra", operation: "responses",
    context: 100000, max_output: 4096, input: ["text"], efforts: ["low", "medium", "high"], fast: false, persistent: false,
  };
  const profile = { origin: ORIGIN, account: ACCOUNT, credential: TOKEN };
  const store = new GatewayCatalogStore();
  const projection = projectGatewayCatalog([route], { origin: ORIGIN });
  store.commit({ profile, revision: "rev-1", fetchedAt: Date.now(), providers: [{ id: "openai", health: "healthy", operations: ["responses"] }], routes: [route], models: projection.models, excluded: projection.excluded });
  const ledger = createGatewayInferenceLedger();
  let fetchCalls = 0;
  const provider = createGatewayProvider({
    catalog: store,
    async activeProfile() { return profile; },
    isProfileActive() { return true; },
    clientFor() { throw new Error("catalog client is unused"); },
    async onUnauthorized() {},
    async onForbidden() {},
    authenticationError: () => "Gateway delegation for this session is no longer valid; request a new delegation or run /gateway login.",
    revalidateProfile: async () => false,
    inference: {
      ledger,
      timeoutMs: 500,
      fetchImpl: async () => { fetchCalls += 1; throw new Error("the request must never be mounted"); },
    },
  });
  const events = [];
  const stream = provider.streamSimple(store.models()[0], { messages: [{ role: "user", content: "ponto de uso", timestamp: 1 }] }, { apiKey: TOKEN, sessionId: "point-of-use-session" });
  for await (const event of stream) events.push(event);
  assert.equal(fetchCalls, 0, "the request was mounted despite a failed point-of-use revalidation");
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  assert.match(last.error.errorMessage, /Gateway delegation for this session is no longer valid/);
  assert.match(last.error.errorMessage, /No automatic retry/i);
  assert.equal(last.error.errorMessage.includes("billing"), true);
  const record = ledger.latest();
  assert.equal(record?.status, "error");
  assert.equal(record?.diagnostic?.code, "authentication");
  assert.equal(record?.diagnostic?.phase, "pre-stream");
}

console.log("gateway subagents smoke: delegated status and usage revalidate the credential per request");
{
  const { createGatewaySimulator } = await jiti.import(path.join(repoRoot, "extensions/gateway/simulator.ts"));
  const { GATEWAY_USAGE_STATUS_KEY } = await jiti.import(path.join(repoRoot, "extensions/gateway/usage.ts"));
  const savedToken = process.env[GATEWAY_DELEGATION_ENV];
  delete process.env[GATEWAY_DELEGATION_ENV];
  const route = {
    route_id: "route-deleg-usage", provider: "openai", model: "gpt-6.3-astra", operation: "responses",
    context: 128000, max_output: 8192, input: ["text"], efforts: ["low"], fast: false, persistent: false,
  };
  const simulator = createGatewaySimulator({
    accounts: [{
      credential: TOKEN, profile: IDENTITY, revision: "rev-deleg",
      providers: [{ id: "openai", health: "healthy", operations: ["responses"] }], routes: [route],
    }],
  });
  const parentId = "deleg-parent-usage";
  const parentRaw = JSON.stringify({ origin: ORIGIN, account: ACCOUNT });
  const generation = gatewayProfileReferenceGeneration(parentRaw);
  const entries = new Map([
    [`pi.gateway.device.v1:${gatewayProfileAccount(parentId)}`, parentRaw],
    [`pi.gateway.device.v1:credential:${ACCOUNT}`, TOKEN],
  ]);
  const vault = {
    async read(service, account) { return entries.get(`${service}:${account}`); },
    async write(service, account, value) { entries.set(`${service}:${account}`, value); },
    async remove(service, account) { entries.delete(`${service}:${account}`); },
  };
  const handlers = new Map();
  const providers = new Map();
  process.env[GATEWAY_DELEGATION_ENV] = issueDelegationGrant({ parentSessionId: parentId, reference: { origin: ORIGIN, account: ACCOUNT }, parentGeneration: generation }).token;
  createGatewayExtension({ vault, fetchImpl: simulator.fetch })({
    registerCommand(name, command) { handlers.set(name, command); },
    on(name, handler) { handlers.set(`event:${name}`, handler); },
    registerProvider(nameOrProvider) {
      const provider = typeof nameOrProvider === "string" ? { id: nameOrProvider } : nameOrProvider;
      providers.set(provider.id, provider);
    },
  });
  const footers = [];
  const childContext = () => {
    const notices = [];
    return {
      notices, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => "deleg-child-usage", getHeader: () => ({}) },
      ui: {
        notify(message, type) { notices.push({ message, type }); },
        setStatus(key, text) { footers.push([key, text]); },
      },
    };
  };
  try {
    handlers.get("event:session_start")({}, childContext());
    const provider = providers.get("gateway");
    await provider.refreshModels({
      credential: { type: "api_key", key: TOKEN, env: { PI_GATEWAY_PROFILE: ACCOUNT, PI_GATEWAY_ORIGIN: ORIGIN } },
      allowNetwork: true, force: true, signal: new AbortController().signal,
      publish: async (publication) => { publication.update?.(); return true; },
    });
    assert.equal(provider.getModels().length, 1, "the delegated catalog did not publish the authorized route");

    const statusMark = simulator.requests().length;
    const statusContext = childContext();
    await handlers.get("gateway").handler("status", statusContext);
    const statusRequests = simulator.requests().slice(statusMark);
    assert.equal(statusRequests.some((request) => request.path === "/v1/me" && request.authorization === `Bearer ${TOKEN}`), true, "delegated status did not read the profile with the delegated credential");
    assert.equal(statusRequests.some((request) => request.path.startsWith("/v1/providers") && request.authorization === `Bearer ${TOKEN}`), true, "delegated status did not list providers with the delegated credential");
    assert.equal(statusContext.notices.some((notice) => notice.type === "info" && /Connected to/.test(notice.message)), true, "delegated status did not report the connected profile");

    const usageMark = simulator.requests().length;
    const usageContext = childContext();
    await handlers.get("gateway").handler("usage route-deleg-usage", usageContext);
    const usageRequests = simulator.requests().slice(usageMark);
    assert.equal(usageRequests.some((request) => request.path.startsWith("/v1/me/usage?") && request.authorization === `Bearer ${TOKEN}`), true, "delegated usage did not read usage with the delegated credential");
    assert.equal(footers.some(([key, text]) => key === GATEWAY_USAGE_STATUS_KEY && typeof text === "string" && text.startsWith("GW ")), true, "delegated usage did not publish the footer");
    assert.equal(usageContext.notices.some((notice) => notice.type === "info" && /effective balance/.test(notice.message)), true, "delegated usage did not report the detail");

    revokeDelegationGrantsForParent(parentId);
    const revokedUsageMark = simulator.requests().length;
    const revokedUsageContext = childContext();
    await handlers.get("gateway").handler("usage route-deleg-usage", revokedUsageContext);
    assert.equal(simulator.requests().slice(revokedUsageMark).length, 0, "a revoked delegation still reached the Gateway on usage");
    assert.equal(revokedUsageContext.notices.some((notice) => notice.type === "error" && /Gateway delegation for this session is no longer valid/.test(notice.message)), true, "revoked delegated usage did not fail closed with the delegation message");
    assert.deepEqual(footers.at(-1), [GATEWAY_USAGE_STATUS_KEY, undefined], "revoked delegated usage left a stale footer");

    const revokedStatusMark = simulator.requests().length;
    const revokedStatusContext = childContext();
    await handlers.get("gateway").handler("status", revokedStatusContext);
    assert.equal(simulator.requests().slice(revokedStatusMark).length, 0, "a revoked delegation still reached the Gateway on status");
    assert.equal(revokedStatusContext.notices.some((notice) => notice.type === "error" && /Gateway delegation for this session is no longer valid/.test(notice.message)), true, "revoked delegated status did not fail closed with the delegation message");
  } finally {
    if (savedToken === undefined) delete process.env[GATEWAY_DELEGATION_ENV];
    else process.env[GATEWAY_DELEGATION_ENV] = savedToken;
  }
}

console.log("gateway subagents smoke: PASS");
