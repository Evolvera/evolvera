import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function sanitizeGatewayDisplayText(value: string, max = 200): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
  const characters = [...cleaned];
  if (characters.length <= max) return cleaned;
  if (max <= 3) return characters.slice(0, max).join("");
  return `${characters.slice(0, max - 3).join("")}...`;
}

export function visibleGatewayWidth(value: string): number {
  return visibleWidth(value);
}

export function truncateGatewayText(value: string, max: number): string {
  if (max <= 0) return "";
  if (visibleWidth(value) <= max) return value;
  const truncated = max <= 3 ? truncateToWidth(value, max, "") : truncateToWidth(value, max, "...");
  return stripTerminalSequences(truncated);
}

export function formatGatewayDateTime(value: string | null | undefined, timeZone?: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const base: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  };
  let formatter: Intl.DateTimeFormat;
  let usedTimeZone = false;
  if (timeZone) {
    try {
      formatter = new Intl.DateTimeFormat("en-CA", { ...base, timeZone });
      usedTimeZone = true;
    } catch {
      formatter = new Intl.DateTimeFormat("en-CA", base);
    }
  } else {
    formatter = new Intl.DateTimeFormat("en-CA", base);
  }
  const parts = Object.fromEntries(formatter.formatToParts(parsed).map((part) => [part.type, part.value]));
  const offset = parts.timeZoneName ?? "UTC";
  const stamp = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${offset}`;
  return usedTimeZone && timeZone ? `${stamp} (${timeZone})` : stamp;
}
