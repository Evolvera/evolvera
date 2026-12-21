import { GATEWAY_API_PREFIX } from "./contract.js";

export interface GatewaySimulatorRecoveryEventInput {
  sequence: number;
  eventId: string;
  eventType: string;
  cursor: string | null;
  toolCallIds?: readonly string[];
  confirmed?: boolean;
  frame?: string;
}

export interface GatewaySimulatorRecoveryStatusEntry {
  status: string;
  retry: number;
  maxRetries?: number;
  resumeSupported?: boolean;
}

export interface GatewaySimulatorRecoveryInput {
  id: string;
  idempotencyKey: string;
  credential: string;
  status?: string;
  retry?: number;
  maxRetries?: number;
  resumeSupported?: boolean;
  events?: readonly GatewaySimulatorRecoveryEventInput[];
  remoteCursor?: string | null;
  statusScript?: readonly GatewaySimulatorRecoveryStatusEntry[];
  eventsMode?: "stream" | "no-replay" | "uncertain";
  cancelMode?: "pending" | "confirmed" | "not-cancellable";
}

export interface GatewaySimulatorRecoveryCall {
  method: string;
  path: string;
  idempotencyKey: string | null;
  authorization: string | null;
  body: string;
  status: number;
}

export interface GatewaySimulatorRecoverySnapshot {
  id: string;
  idempotencyKey: string;
  status: string;
  retry: number;
  maxRetries: number;
  resumeSupported: boolean;
  scriptIndex: number;
}

export interface GatewaySimulatorRecoveryPatch {
  status?: string;
  retry?: number;
  maxRetries?: number;
  resumeSupported?: boolean;
  eventsMode?: "stream" | "no-replay" | "uncertain";
  cancelMode?: "pending" | "confirmed" | "not-cancellable";
  statusScript?: readonly GatewaySimulatorRecoveryStatusEntry[];
  events?: readonly GatewaySimulatorRecoveryEventInput[];
}

interface RecoveryEventRecord {
  sequence: number;
  eventId: string;
  eventType: string;
  cursor: string | null;
  toolCallIds: string[];
  confirmed: boolean;
  frame?: string;
}

interface RecoveryRecord {
  id: string;
  idempotencyKey: string;
  credential: string;
  status: string;
  retry: number;
  maxRetries: number;
  resumeSupported: boolean;
  events: RecoveryEventRecord[];
  remoteCursor: string | null;
  statusScript: readonly GatewaySimulatorRecoveryStatusEntry[];
  scriptIndex: number;
  eventsMode: "stream" | "no-replay" | "uncertain";
  cancelMode: "pending" | "confirmed" | "not-cancellable";
  cancelLocked: boolean;
}

const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "expired"]);

function buildRecord(input: GatewaySimulatorRecoveryInput): RecoveryRecord {
  if (!input.id || !input.idempotencyKey || !input.credential) {
    throw new Error("Synthetic recovery record requires id, idempotencyKey and credential.");
  }
  return {
    id: input.id,
    idempotencyKey: input.idempotencyKey,
    credential: input.credential,
    status: input.status ?? "recovering",
    retry: input.retry ?? 0,
    maxRetries: input.maxRetries ?? 3,
    resumeSupported: input.resumeSupported ?? true,
    events: (input.events ?? []).map((event) => ({
      sequence: event.sequence,
      eventId: event.eventId,
      eventType: event.eventType,
      cursor: event.cursor,
      toolCallIds: [...(event.toolCallIds ?? [])],
      confirmed: event.confirmed ?? true,
      ...(event.frame !== undefined ? { frame: event.frame } : {}),
    })).sort((left, right) => left.sequence - right.sequence),
    remoteCursor: input.remoteCursor ?? null,
    statusScript: [...(input.statusScript ?? [])],
    scriptIndex: 0,
    eventsMode: input.eventsMode ?? "stream",
    cancelMode: input.cancelMode ?? "pending",
    cancelLocked: false,
  };
}

function eventMetadata(record: RecoveryRecord, after: number): Record<string, unknown>[] {
  return record.events
    .filter((event) => event.sequence > after)
    .map((event) => ({
      sequence: event.sequence,
      eventId: event.eventId,
      eventType: event.eventType,
      cursor: event.cursor,
      toolCallIds: [...event.toolCallIds],
      confirmed: event.confirmed,
    }));
}

function recoveryHeaders(record: RecoveryRecord): Record<string, string> {
  if (record.retry <= 0) return {};
  return { "x-gateway-recovery": `${Math.min(record.retry, record.maxRetries)}/${record.maxRetries}` };
}

export class GatewaySimulatorRecoveryControl {
  private readonly records = new Map<string, RecoveryRecord>();
  private readonly recorded: GatewaySimulatorRecoveryCall[] = [];

  put(input: GatewaySimulatorRecoveryInput): void {
    this.records.set(input.id, buildRecord(input));
  }

  patch(id: string, patch: GatewaySimulatorRecoveryPatch): void {
    const record = this.records.get(id);
    if (!record) throw new Error(`Synthetic recovery record ${id} is absent.`);
    if (patch.status !== undefined) record.status = patch.status;
    if (patch.retry !== undefined) record.retry = patch.retry;
    if (patch.maxRetries !== undefined) record.maxRetries = patch.maxRetries;
    if (patch.resumeSupported !== undefined) record.resumeSupported = patch.resumeSupported;
    if (patch.eventsMode !== undefined) record.eventsMode = patch.eventsMode;
    if (patch.cancelMode !== undefined) record.cancelMode = patch.cancelMode;
    if (patch.statusScript !== undefined) {
      record.statusScript = [...patch.statusScript];
      record.scriptIndex = 0;
    }
    if (patch.events !== undefined) {
      record.events = patch.events.map((event) => ({
        sequence: event.sequence,
        eventId: event.eventId,
        eventType: event.eventType,
        cursor: event.cursor,
        toolCallIds: [...(event.toolCallIds ?? [])],
        confirmed: event.confirmed ?? true,
        ...(event.frame !== undefined ? { frame: event.frame } : {}),
      })).sort((left, right) => left.sequence - right.sequence);
    }
  }

  get(id: string): GatewaySimulatorRecoverySnapshot | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    return {
      id: record.id,
      idempotencyKey: record.idempotencyKey,
      status: record.status,
      retry: record.retry,
      maxRetries: record.maxRetries,
      resumeSupported: record.resumeSupported,
      scriptIndex: record.scriptIndex,
    };
  }

  findByKey(idempotencyKey: string, credential: string): GatewaySimulatorRecoverySnapshot | undefined {
    for (const record of this.records.values()) {
      if (record.idempotencyKey === idempotencyKey && record.credential === credential) return this.get(record.id);
    }
    return undefined;
  }

  calls(): readonly GatewaySimulatorRecoveryCall[] {
    return this.recorded.map((call) => ({ ...call }));
  }

  resetCalls(): void {
    this.recorded.length = 0;
  }

  private advance(record: RecoveryRecord): void {
    if (record.cancelLocked) return;
    if (record.statusScript.length === 0) return;
    const index = Math.min(record.scriptIndex, record.statusScript.length - 1);
    const entry = record.statusScript[index];
    record.status = entry.status;
    record.retry = entry.retry;
    if (entry.maxRetries !== undefined) record.maxRetries = entry.maxRetries;
    if (entry.resumeSupported !== undefined) record.resumeSupported = entry.resumeSupported;
    if (record.scriptIndex < record.statusScript.length) record.scriptIndex += 1;
  }

  private owned(id: string, token: string | undefined): RecoveryRecord | undefined {
    const record = this.records.get(id);
    if (!record || !token || record.credential !== token) return undefined;
    return record;
  }

  private meta(record: RecoveryRecord): Record<string, unknown> {
    return {
      status: record.status,
      retry: record.retry,
      max_retries: record.maxRetries,
      resume_supported: record.resumeSupported,
    };
  }

  handle(input: {
    method: string;
    pathname: string;
    query: URLSearchParams;
    headers: Headers;
    rawBody: string;
    token?: string;
  }): Response | undefined {
    const { method, pathname, query, headers, rawBody, token } = input;
    const queryText = query.toString();
    const fullPath = queryText ? `${pathname}?${queryText}` : pathname;
    const prefix = `${GATEWAY_API_PREFIX}/`;
    if (!pathname.startsWith(prefix)) return undefined;
    const rest = pathname.slice(prefix.length);
    if (rest === "requests/by-key" && method === "GET") {
      const key = headers.get("idempotency-key") ?? "";
      let record: RecoveryRecord | undefined;
      for (const candidate of this.records.values()) {
        if (candidate.idempotencyKey === key && token && candidate.credential === token) {
          record = candidate;
          break;
        }
      }
      if (!record) return this.finish({ method, path: fullPath, key, token, rawBody }, Response.json({ error: "request_not_found" }, { status: 404 }));
      this.advance(record);
      return this.finish({ method, path: fullPath, key, token, rawBody }, Response.json(
        { id: record.id, ...this.meta(record), recovery_stage: record.retry > 0 ? `${Math.min(record.retry, record.maxRetries)}/${record.maxRetries}` : null },
        { status: 200, headers: { "cache-control": "no-store", ...recoveryHeaders(record) } },
      ));
    }
    if (rest.startsWith("requests/") && method === "GET") {
      const id = decodeURIComponent(rest.slice("requests/".length));
      const record = this.owned(id, token);
      if (!record) return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "request_not_found" }, { status: 404 }));
      this.advance(record);
      return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
        this.meta(record),
        { status: 200, headers: { "cache-control": "no-store", ...recoveryHeaders(record) } },
      ));
    }
    if (rest.startsWith("jobs/") && method === "GET") {
      const segments = rest.slice("jobs/".length).split("/");
      const id = decodeURIComponent(segments[0] ?? "");
      const record = this.owned(id, token);
      if (!record) return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "job_not_found" }, { status: 404 }));
      if (segments[1] === "events") {
        const afterRaw = query.get("after") ?? "";
        const after = afterRaw === "" ? 0 : Number(afterRaw);
        if (!Number.isSafeInteger(after) || after < 0) {
          return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "invalid_cursor" }, { status: 400 }));
        }
        if (record.status === "cancel_pending") {
          return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
            { status: "cancel_pending", pending: true, resume_supported: record.resumeSupported },
            { status: 202, headers: { "cache-control": "no-store" } },
          ));
        }
        if (record.eventsMode === "uncertain") {
          return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
            { status: "uncertain", resume_supported: false, events: eventMetadata(record, after) },
            { status: 409, headers: { "cache-control": "no-store" } },
          ));
        }
        if (record.eventsMode === "no-replay" || !record.resumeSupported || record.status === "failed" || record.status === "cancelled" || record.status === "expired") {
          return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
            { status: record.status, resume_supported: false, events: eventMetadata(record, after) },
            { status: 200, headers: { "cache-control": "no-store", ...recoveryHeaders(record) } },
          ));
        }
        const frames = record.events.filter((event) => event.sequence > after && event.frame !== undefined).map((event) => event.frame!);
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            controller.close();
            if (!TERMINAL_STATES.has(record.status)) record.status = "succeeded";
          },
        });
        return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-request-id": record.id,
            ...recoveryHeaders(record),
          },
        }));
      }
      return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
        {
          id: record.id,
          ...this.meta(record),
          remote_cursor: record.remoteCursor,
          events: eventMetadata(record, 0),
        },
        { status: 200, headers: { "cache-control": "no-store", ...recoveryHeaders(record) } },
      ));
    }
    if (rest.startsWith("jobs/") && rest.endsWith("/cancel") && method === "POST") {
      const id = decodeURIComponent(rest.slice("jobs/".length, -"/cancel".length));
      const record = this.owned(id, token);
      if (!record) return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "job_not_found" }, { status: 404 }));
      if (rawBody.trim() !== "") {
        try {
          const parsed = JSON.parse(rawBody) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "invalid_cancellation" }, { status: 400 }));
          }
          const value = (parsed as Record<string, unknown>).reason;
          if (value !== undefined && (typeof value !== "string" || value.trim().length === 0 || value.length > 256)) {
            return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "invalid_cancellation" }, { status: 400 }));
          }
        } catch {
          return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json({ error: "invalid_cancellation" }, { status: 400 }));
        }
      }
      if (record.status === "cancelled") {
        return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
          { status: "cancelled", pending: false, confirmed: true },
          { status: 200, headers: { "cache-control": "no-store" } },
        ));
      }
      if (record.status !== "cancel_pending" && TERMINAL_STATES.has(record.status)) {
        return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
          { status: "not_cancellable", pending: false, confirmed: false },
          { status: 409, headers: { "cache-control": "no-store" } },
        ));
      }
      if (record.cancelMode === "not-cancellable") {
        return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
          { status: "not_cancellable", pending: false, confirmed: false },
          { status: 409, headers: { "cache-control": "no-store" } },
        ));
      }
      if (record.cancelMode === "confirmed") {
        record.cancelLocked = true;
        record.status = "cancelled";
        return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
          { status: "cancelled", pending: false, confirmed: true },
          { status: 200, headers: { "cache-control": "no-store" } },
        ));
      }
      record.cancelLocked = true;
      record.status = "cancel_pending";
      return this.finish({ method, path: fullPath, key: headers.get("idempotency-key"), token, rawBody }, Response.json(
        { status: "cancel_pending", pending: true, confirmed: false },
        { status: 202, headers: { "cache-control": "no-store" } },
      ));
    }
    return undefined;
  }

  private finish(input: { method: string; path: string; key: string | null; token: string | undefined; rawBody: string }, response: Response): Response {
    this.recorded.push({
      method: input.method,
      path: input.path,
      idempotencyKey: input.key,
      authorization: input.token ? `Bearer ${input.token}` : null,
      body: input.rawBody,
      status: response.status,
    });
    return response;
  }
}

export function createGatewayRecoverySimulator(initial: readonly GatewaySimulatorRecoveryInput[] = []): GatewaySimulatorRecoveryControl {
  const control = new GatewaySimulatorRecoveryControl();
  for (const record of initial) control.put(record);
  return control;
}
