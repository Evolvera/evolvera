import type { GatewayOfficialQuota, GatewayUsage, GatewayUsageMeasurement } from "./contract.js";
import { formatGatewayDateTime, sanitizeGatewayDisplayText, truncateGatewayText, visibleGatewayWidth } from "./format.js";

export const GATEWAY_USAGE_STATUS_KEY = "gateway-usage";
export const GATEWAY_USAGE_FOOTER_MAX_COLUMNS = 80;
export const GATEWAY_USAGE_REFRESH_DELAY_MS = 200;

export interface GatewayUsageQuantity {
  value: string | null;
  quality: GatewayUsageMeasurement;
}

export interface GatewayQuotaPresentation {
  kind: "unavailable" | "stale" | "zero" | "available" | "estimated";
  text: string;
  compact: string;
}

export interface GatewayUsageView {
  routeId: string;
  available: GatewayUsageQuantity;
  used: GatewayUsageQuantity;
  reserved: GatewayUsageQuantity;
  pending: GatewayUsageQuantity;
  bindingRule: string | null;
  nextRelease: string | null;
  monthlyUsed: GatewayUsageQuantity;
  monthlyCap: GatewayUsageQuantity;
  weeklyUsed: GatewayUsageQuantity;
  weeklyCap: GatewayUsageQuantity;
  quota: GatewayQuotaPresentation;
  asOf: string | null;
  footer: string;
  detail: string;
}

function normalizeQuality(value: string | null | undefined, fallback: GatewayUsageMeasurement): GatewayUsageMeasurement {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "measured" || text === "real" || text === "official" || text === "confirmed") return "measured";
  if (text === "derived" || text === "calculated" || text === "effective") return "derived";
  if (text === "estimated" || text === "estimate") return "estimated";
  if (text === "unavailable" || text === "absent" || text === "unknown" || text === "missing") return "absent";
  return fallback;
}

function quantity(value: string | null | undefined, explicit: string | null | undefined, fallback: GatewayUsageMeasurement): GatewayUsageQuantity {
  if (value === null || value === undefined) return { value: null, quality: "absent" };
  const quality = normalizeQuality(explicit, fallback);
  if (quality === "absent") return { value: null, quality: "absent" };
  return { value, quality };
}

function quotaNumber(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/%$/, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function percentLike(unit: string): boolean {
  const normalized = unit.trim().toLowerCase();
  return normalized === "%" || normalized.includes("percent");
}

function unitSuffix(unit: string): string {
  if (!unit) return "";
  return percentLike(unit) ? "%" : ` ${sanitizeGatewayDisplayText(unit, 32)}`;
}

function quotaValuesText(used: number | null, remaining: number | null, unit: string): string {
  const suffix = unitSuffix(unit);
  const parts: string[] = [];
  if (used !== null) parts.push(`used ${used}${suffix}`);
  if (remaining !== null) parts.push(`remaining ${remaining}${suffix}`);
  return parts.join(", ");
}

function quotaCompactValue(used: number | null, remaining: number | null, unit: string): string {
  const suffix = unitSuffix(unit);
  if (remaining !== null) return `${remaining}${suffix} left`;
  if (used !== null) return `${used}${suffix} used`;
  return "official";
}

function describeQuota(usage: GatewayUsage, now: number): GatewayQuotaPresentation {
  const quota = usage.official_quota;
  const reason = usage.official_quota_reason ?? (usage.unavailable?.includes("official_quota") ? "not provided" : undefined);
  const unavailableText = `unavailable${reason ? ` (${sanitizeGatewayDisplayText(reason, 80)})` : " (not provided)"}`;
  if (quota === null || quota === undefined) {
    return { kind: "unavailable", text: unavailableText, compact: "quota unavailable" };
  }
  if (typeof quota === "string") {
    const value = sanitizeGatewayDisplayText(quota, 64);
    const numeric = quotaNumber(quota);
    if (numeric === 0) return { kind: "zero", text: `0% remaining (official value ${value})`, compact: "quota 0%" };
    return { kind: "available", text: `official value ${value}`, compact: `quota ${value}` };
  }
  const record: GatewayOfficialQuota = quota;
  const quality = normalizeQuality(record.quality, "measured");
  const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : "";
  const unit = typeof record.unit === "string" ? record.unit.trim() : "";
  const source = typeof record.source === "string" ? sanitizeGatewayDisplayText(record.source, 64) : "";
  const group = typeof record.group === "string" ? sanitizeGatewayDisplayText(record.group, 64) : "";
  const used = quotaNumber(record.used);
  const remaining = quotaNumber(record.remaining);
  const observed = formatGatewayDateTime(record.observed_at ?? null, null);
  const validUntil = formatGatewayDateTime(record.valid_until ?? null, null);
  const reset = formatGatewayDateTime(record.reset_at ?? null, null);
  const validityMs = typeof record.valid_until === "string" ? Date.parse(record.valid_until) : Number.NaN;
  const expired = Number.isFinite(validityMs) && validityMs <= now;
  const stale = status === "stale" || status === "expired" || expired;
  const unavailable = status === "unavailable" || status === "absent";
  const detailParts = [
    source ? `source ${source}` : "source not provided",
    group ? `group ${group}` : null,
    observed ? `observed ${observed}` : null,
    validUntil ? `valid until ${validUntil}` : null,
    reset ? `reset ${reset}` : null,
  ].filter((entry): entry is string => !!entry).join("; ");
  const valuesText = quotaValuesText(used, remaining, unit);
  if (unavailable) {
    const detail = reason ? ` (${sanitizeGatewayDisplayText(reason, 80)})` : "";
    return { kind: "unavailable", text: `unavailable${detail}`, compact: "quota unavailable" };
  }
  if (quality === "estimated") {
    return { kind: "estimated", text: `estimated${valuesText ? ` ${valuesText}` : ""}; not official; ${detailParts}`, compact: "quota estimated" };
  }
  if (stale) {
    const staleDetails = [
      observed ? `last observed ${observed}` : null,
      validUntil ? `valid until ${validUntil}` : null,
      detailParts,
    ].filter((entry): entry is string => !!entry).join("; ");
    return { kind: "stale", text: `stale (Desatualizada)${staleDetails ? `; ${staleDetails}` : ""}`, compact: "quota stale" };
  }
  const percent = percentLike(unit);
  const zero = status === "zero" || (remaining !== null && remaining === 0) || (percent && used !== null && used >= 100);
  if (zero) {
    const zeroValue = percent ? "0% remaining" : `0${unitSuffix(unit)} remaining`;
    const zeroDetail = [
      valuesText,
      `official${source ? `; ${detailParts}` : `; ${detailParts}`}`,
    ].filter((entry): entry is string => !!entry).join("; ");
    return { kind: "zero", text: `${zeroValue}${zeroDetail ? ` (${zeroDetail})` : ""}`, compact: percent ? "quota 0%" : "quota zero" };
  }
  if (used === null && remaining === null) {
    return { kind: "unavailable", text: `unavailable (values not provided; ${detailParts})`, compact: "quota unavailable" };
  }
  return { kind: "available", text: `${valuesText} (official; ${detailParts})`, compact: `quota ${quotaCompactValue(used, remaining, unit)}` };
}

function formatMoneyQuantity(entry: GatewayUsageQuantity): string {
  if (entry.value === null) return `unavailable (${entry.quality})`;
  return `US$ ${sanitizeGatewayDisplayText(entry.value, 64)} (${entry.quality})`;
}

function formatQuantityLine(label: string, entry: GatewayUsageQuantity): string {
  return `${label}: ${formatMoneyQuantity(entry)}`;
}

function formatCapText(label: string, value: GatewayUsageQuantity): string {
  if (value.value === null) return `${label} unavailable`;
  return `${label} US$ ${sanitizeGatewayDisplayText(value.value, 64)} (limit)`;
}

function buildFooterText(balance: string, rule: string, quota: string): string {
  const fixed = `GW ${balance}`;
  const candidate = `${fixed} | ${rule} | ${quota}`;
  if (visibleGatewayWidth(candidate) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS) return candidate;
  const separators = 6;
  const ruleBudget = GATEWAY_USAGE_FOOTER_MAX_COLUMNS - visibleGatewayWidth(fixed) - visibleGatewayWidth(quota) - separators;
  if (ruleBudget >= 4) {
    const shortened = truncateGatewayText(rule, ruleBudget);
    const text = `${fixed} | ${shortened} | ${quota}`;
    if (visibleGatewayWidth(text) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS) return text;
  }
  const fallback = `${fixed} | ${quota}`;
  if (visibleGatewayWidth(fallback) <= GATEWAY_USAGE_FOOTER_MAX_COLUMNS) return fallback;
  return truncateGatewayText(fallback, GATEWAY_USAGE_FOOTER_MAX_COLUMNS);
}

export function buildGatewayUsageView(usage: GatewayUsage, options: { routeId: string; now?: number }): GatewayUsageView {
  const now = options.now ?? Date.now();
  const topQuality = usage.quality ?? usage.usage?.quality ?? undefined;
  const available = quantity(usage.available_usd ?? usage.usage?.free ?? null, topQuality, "derived");
  const used = quantity(usage.used_usd ?? usage.usage?.used ?? null, topQuality, "measured");
  const reserved = quantity(usage.reserved_usd ?? usage.usage?.reserved ?? null, topQuality, "measured");
  const pending = quantity(usage.pending_usd ?? null, topQuality, "measured");
  const monthlyUsed = quantity(usage.monthly_used_usd ?? null, topQuality, "measured");
  const monthlyCap = quantity(usage.monthly_cap_usd ?? null, topQuality, "derived");
  const weeklyUsed = quantity(usage.weekly_used_usd ?? null, topQuality, "measured");
  const weeklyCap = quantity(usage.weekly_cap_usd ?? null, topQuality, "derived");
  const bindingRuleRaw = usage.binding_rule ?? usage.usage?.limitingRule ?? null;
  const bindingRule = bindingRuleRaw === null ? null : sanitizeGatewayDisplayText(bindingRuleRaw, 200);
  const timezone = usage.timezone ?? null;
  const nextReleaseRaw = usage.next_release ?? usage.reset_at ?? usage.usage?.resetsAt ?? null;
  const nextRelease = formatGatewayDateTime(nextReleaseRaw, timezone)
    ?? (nextReleaseRaw ? sanitizeGatewayDisplayText(nextReleaseRaw, 64) : null);
  const asOfRaw = usage.as_of ?? null;
  const asOf = formatGatewayDateTime(asOfRaw, timezone) ?? (asOfRaw ? sanitizeGatewayDisplayText(asOfRaw, 64) : null);
  const quota = describeQuota(usage, now);
  const routeId = sanitizeGatewayDisplayText(options.routeId, 200);
  const balanceLine = available.value === null
    ? `effective balance: unavailable (${available.quality})`
    : `effective balance: US$ ${sanitizeGatewayDisplayText(available.value, 64)} (${available.quality})`;
  const lines = [
    `Gateway usage · route ${routeId}`,
    balanceLine,
    formatQuantityLine("used", used),
    formatQuantityLine("reserved", reserved),
    formatQuantityLine("pending", pending),
    `most restrictive window: ${bindingRule ?? "unavailable"}`,
    `next release: ${nextRelease ?? "unavailable"}`,
    `monthly: used ${formatMoneyQuantity(monthlyUsed)}, ${formatCapText("cap", monthlyCap)}`,
    `weekly: used ${formatMoneyQuantity(weeklyUsed)}, ${formatCapText("cap", weeklyCap)}`,
    `official quota: ${quota.text}`,
    `as of: ${asOf ?? "unavailable"}`,
  ];
  const balanceText = available.value === null
    ? "balance n/a"
    : `US$ ${sanitizeGatewayDisplayText(available.value, 48)}`;
  const estimateSuffix = available.quality === "estimated" ? " (est)" : "";
  const ruleText = bindingRule ?? "rule n/a";
  const footer = buildFooterText(`${balanceText}${estimateSuffix}`, ruleText, quota.compact);
  return {
    routeId: options.routeId,
    available,
    used,
    reserved,
    pending,
    bindingRule,
    nextRelease,
    monthlyUsed,
    monthlyCap,
    weeklyUsed,
    weeklyCap,
    quota,
    asOf,
    footer,
    detail: lines.join("\n"),
  };
}
