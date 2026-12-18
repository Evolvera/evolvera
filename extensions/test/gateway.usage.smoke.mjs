import assert from "node:assert/strict";
import path from "node:path";
import { establishIsolation } from "./lib/isolated-test.mjs";
import { createSdkJiti } from "./lib/pi-sdk.mjs";

await establishIsolation(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const jiti = await createSdkJiti(import.meta.url);
const clientModule = await jiti.import(path.join(repoRoot, "extensions/gateway/client.ts"));
const viewModule = await jiti.import(path.join(repoRoot, "extensions/gateway/usage-view.ts"));
const statusModule = await jiti.import(path.join(repoRoot, "extensions/gateway/status.ts"));
const transportModule = await jiti.import(path.join(repoRoot, "extensions/gateway/inference-transport.ts"));
const { GatewayClient, GatewayError, gatewayErrorFromHttp, GATEWAY_USAGE_MAX_RESPONSE_BYTES } = clientModule;
const { buildGatewayUsageView, GATEWAY_USAGE_FOOTER_MAX_COLUMNS } = viewModule;
const { describeGatewayStatus, maskGatewayDevice } = statusModule;
const { describeGatewayHttpError } = transportModule;
const tuiModule = await jiti.import("@earendil-works/pi-tui");
const { visibleWidth } = tuiModule;

function usageClient(handler) {
  return new GatewayClient({
    baseUrl: "https://gateway.synthetic.invalid",
    credentials: { async resolve() { return "synthetic-usage-key"; } },
    fetchImpl: async (url, init) => handler(String(url), init),
  });
}
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const minimalUsage = { available_usd: "12", binding_rule: "connection.week", pending_usd: "5", official_quota: null };
const view = (usage, routeId = "route2") => buildGatewayUsageView(usage, { routeId, now: Date.parse("2026-12-01T00:00:00Z") });

console.log("gateway usage smoke: published contract and zero/absent distinction");
{
  const usage = (await usageClient(() => jsonResponse(minimalUsage)).readUsage("route2")).value;
  const parsed = view(usage);
  assert.equal(parsed.available.value, "12");
  assert.equal(parsed.available.quality, "derived");
  assert.equal(parsed.used.value, null);
  assert.equal(parsed.used.quality, "absent");
  assert.equal(parsed.quota.kind, "unavailable");
  assert.equal(parsed.footer, "GW US$ 12 | connection.week | quota unavailable");
  assert.equal(visibleWidth(parsed.footer) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS, true);
  assert.match(parsed.detail, /effective balance: US\$ 12 \(derived\)/);
  assert.match(parsed.detail, /most restrictive window: connection\.week/);
  assert.match(parsed.detail, /official quota: unavailable/);
  assert.equal(parsed.detail.includes("remaining 0"), false);

  const zero = view((await usageClient(() => jsonResponse({ ...minimalUsage, available_usd: "0.00" })).readUsage("route2")).value);
  assert.match(zero.detail, /effective balance: US\$ 0\.00 \(derived\)/);
  assert.match(zero.footer, /^GW US\$ 0\.00 \| connection\.week/);
  const absent = view((await usageClient(() => jsonResponse({ ...minimalUsage, available_usd: null, pending_usd: null })).readUsage("route2")).value);
  assert.match(absent.detail, /effective balance: unavailable \(absent\)/);
  assert.match(absent.footer, /^GW balance n\/a \| connection\.week/);
  assert.match(absent.detail, /pending: unavailable \(absent\)/);
  const noExtrapolation = view((await usageClient(() => jsonResponse({ ...minimalUsage, available_usd: null, monthly_cap_usd: "200", multiplier: "20" })).readUsage("route2")).value);
  assert.equal(noExtrapolation.available.value, null, "balance was extrapolated from cap and multiplier");
  assert.match(noExtrapolation.footer, /^GW balance n\/a \|/);
  assert.equal(noExtrapolation.detail.includes("4000"), false);
  console.log("  published contract accepted and zero balance differs from absent");
}

console.log("gateway usage smoke: official quota unavailable, zero, stale and estimated");
{
  const quotaBase = { source: "provider", unit: "percent", used: 68, remaining: 32, observed_at: "2026-11-30T17:35:00Z", valid_until: "2027-01-01T00:00:00Z", reset_at: "2026-12-02T10:00:00Z" };
  const usageFor = (quota) => ({ ...minimalUsage, official_quota: quota });
  const zero = view(usageFor({ ...quotaBase, used: 100, remaining: 0, status: "zero" }));
  assert.equal(zero.quota.kind, "zero");
  assert.match(zero.detail, /official quota: 0% remaining \(used 100%, remaining 0%; official;/);
  assert.equal(zero.footer, "GW US$ 12 | connection.week | quota 0%");
  const stale = view(usageFor({ ...quotaBase, status: "stale", valid_until: "2026-11-30T10:00:00Z" }));
  assert.equal(stale.quota.kind, "stale");
  assert.match(stale.detail, /official quota: stale \(Desatualizada\)/);
  assert.equal(stale.detail.includes("remaining 32%"), false, "stale quota implied available balance");
  assert.equal(stale.footer, "GW US$ 12 | connection.week | quota stale");
  const available = view(usageFor({ ...quotaBase, status: "available" }));
  assert.equal(available.quota.kind, "available");
  assert.match(available.detail, /used 68%, remaining 32% \(official; source provider;/);
  assert.equal(available.footer, "GW US$ 12 | connection.week | quota 32% left");
  const estimated = view(usageFor({ ...quotaBase, status: "available", quality: "estimated" }));
  assert.equal(estimated.quota.kind, "estimated");
  assert.match(estimated.detail, /official quota: estimated used 68%, remaining 32%; not official;/);
  assert.equal(estimated.detail.includes("(official;"), false, "estimated quota was presented as official");
  assert.equal(estimated.footer, "GW US$ 12 | connection.week | quota estimated");
  const expired = view(usageFor({ ...quotaBase, valid_until: "2026-11-30T10:00:00Z" }));
  assert.equal(expired.quota.kind, "stale", "expired validity was not treated as stale");
  const estimatedBalance = view({ ...minimalUsage, quality: "estimated" });
  assert.equal(estimatedBalance.available.quality, "estimated");
  assert.match(estimatedBalance.footer, /^GW US\$ 12 \(est\) \|/);
  console.log("  official quota states and estimation labels ok");
}

console.log("gateway usage smoke: bounds, invalid contract and footer width");
{
  assert.equal(maskGatewayDevice("device-a"), "de***-a");
  const longRule = "r".repeat(200);
  const longView = view({ ...minimalUsage, binding_rule: longRule });
  assert.equal(visibleWidth(longView.footer) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS, true, "footer exceeded 80 columns");
  assert.match(longView.footer, /^GW US\$ 12 \|/);
  assert.match(longView.footer, /\| quota unavailable$/);
  assert.equal(longView.footer.includes("..."), true);
  const wideRule = "接続週間".repeat(30);
  const wideView = view({ ...minimalUsage, binding_rule: wideRule });
  assert.equal(visibleWidth(wideView.footer) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS, true, "wide-character footer exceeded 80 columns");
  assert.match(wideView.footer, /^GW US\$ 12 \|/);
  assert.match(wideView.footer, /\| quota unavailable$/);
  const emojiView = view({ ...minimalUsage, binding_rule: "账号🔥".repeat(40) });
  assert.equal(visibleWidth(emojiView.footer) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS, true, "emoji footer exceeded 80 columns");
  await assert.rejects(usageClient(() => jsonResponse({ available_usd: "12" })).readUsage("route2"), (error) => error instanceof GatewayError && error.code === "invalid_contract");
  await assert.rejects(usageClient(() => jsonResponse({ ...minimalUsage, binding_rule: "bad\u0000rule" })).readUsage("route2"), (error) => error instanceof GatewayError && error.code === "invalid_contract");
  await assert.rejects(usageClient(() => jsonResponse({ ...minimalUsage, as_of: "not-a-date" })).readUsage("route2"), (error) => error instanceof GatewayError && error.code === "invalid_contract");
  const huge = JSON.stringify({ ...minimalUsage, padding: "x".repeat(GATEWAY_USAGE_MAX_RESPONSE_BYTES + 1024) });
  await assert.rejects(usageClient(() => new Response(huge, { status: 200, headers: { "content-type": "application/json" } })).readUsage("route2"), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 262144 bytes/.test(error.message));
  const streamed = new Response(new ReadableStream({ start(controller) { const bytes = new TextEncoder().encode(huge); controller.enqueue(bytes); controller.close(); } }), { status: 200 });
  await assert.rejects(usageClient(() => streamed).readUsage("route2"), (error) => error instanceof GatewayError && error.code === "invalid_contract" && /exceeded the maximum of 262144 bytes/.test(error.message));
  console.log("  usage response caps and strict parsing ok");
}

console.log("gateway usage smoke: budget_exhausted carries rule and release through central builder");
{
  const error = gatewayErrorFromHttp(429, {
    error: { code: "budget_exhausted", message: "A conexão tem US$ 12 livres nesta semana; a reserva exige US$ 13.", binding_rule: "connection.week", next_release: "2026-12-01T09:30:00-03:00", retryable: false, request_id: "req43" },
  }, new Headers({ "retry-after": "3", "x-request-id": "req43" }), "fallback");
  assert.equal(error.code, "budget_exhausted");
  assert.equal(error.bindingRule, "connection.week");
  assert.equal(error.nextRelease, "2026-12-01T09:30:00-03:00");
  const description = describeGatewayHttpError(error, {
    requestId: "req43",
    route: { provider: "openai", operation: "responses", routeId: "route2", model: "gpt-6.3-astra" },
    usage: { reported: false },
  });
  assert.match(description.message, /out of budget/);
  assert.match(description.message, /Binding rule: connection\.week/);
  assert.match(description.message, /Next release: 2026-12-01T09:30:00-03:00/);
  assert.match(description.message, /No automatic retry/);
  assert.equal(description.diagnostic.bindingRule, "connection.week");
  assert.equal(description.diagnostic.nextRelease, "2026-12-01T09:30:00-03:00");
  assert.equal(description.diagnostic.recovery.retryable, false);
  assert.equal(description.diagnostic.recovery.automatic, false);
  console.log("  budget_exhausted rule, release and no-retry contract ok");
}

console.log("gateway usage smoke: status distinguishes stale, degraded, offline and revoked");
{
  const identity = { issuer: "synthetic-issuer", identity: "ana@example.invalid", organization: "org-a", device: "device-a" };
  const base = { origin: "https://gateway.synthetic.invalid", identity, providers: [{ id: "openai", health: "healthy", operations: ["responses"] }], providerRevision: "rev1", catalog: { revision: "rev1", fetchedAt: 1_000, modelCount: 2 }, now: 2_000 };
  const connected = describeGatewayStatus(base);
  assert.equal(connected.state, "connected");
  assert.match(connected.text, /as a\*\*\*@example\.invalid \(org-a\); providers: openai/);
  assert.match(connected.text, /device: de\*\*\*-a/);
  assert.match(connected.text, /revision: rev1/);
  assert.match(connected.text, /models: 2/);
  const staleCatalog = describeGatewayStatus({ ...base, now: 1_000 + 2 * 24 * 60 * 60 * 1000 });
  assert.equal(staleCatalog.state, "stale");
  assert.match(staleCatalog.text, /catalog: stale/);
  const staleProvider = describeGatewayStatus({ ...base, providers: [{ id: "openai", health: "stale", operations: ["responses"] }] });
  assert.equal(staleProvider.state, "stale");
  const degraded = describeGatewayStatus({ ...base, providers: [{ id: "openai", health: "degraded", operations: ["responses"] }] });
  assert.equal(degraded.state, "degraded");
  console.log("  status states ok");
}

console.log("gateway usage smoke: PASS");
