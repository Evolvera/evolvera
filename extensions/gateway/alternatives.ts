import { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { classifyGatewayFallback, gatewayAlternativePlan } from "./access.js";
import { createGatewayInferenceStream, type GatewayInferenceHosts } from "./inference.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function alternativeModelFor(hosts: GatewayInferenceHosts, model: unknown, sessionId: unknown): unknown {
  const planned = gatewayAlternativePlan(sessionId);
  if (!planned || planned.length === 0) return undefined;
  const snapshot = hosts.catalog.current;
  if (!snapshot) return undefined;
  const failed = isRecord(model) ? model : undefined;
  const failedId = typeof failed?.id === "string" ? failed.id : undefined;
  const failedRoute = isRecord(failed?.route) ? failed.route : undefined;
  for (const id of planned) {
    if (id === failedId) continue;
    const candidate = snapshot.models.find((entry) => entry.id === id);
    if (!candidate) continue;
    if (typeof failedRoute?.operation === "string" && candidate.route.operation !== failedRoute.operation) continue;
    return candidate;
  }
  return undefined;
}

/**
 * One request may use a pre-authorized alternative route only when the Gateway refuses the
 * attempt before any acceptance with a non-ambiguous dependency failure. Everything else,
 * including uncertain acceptance and post-content failures, is surfaced unchanged.
 */
export function createGatewayResilientStream(
  hosts: GatewayInferenceHosts,
  model: unknown,
  context: unknown,
  options: unknown,
  simple: boolean,
): AssistantMessageEventStream {
  const outer = new AssistantMessageEventStream();
  const sessionId = isRecord(options) ? options.sessionId : undefined;
  void (async () => {
    const first = createGatewayInferenceStream(hosts, model, context, options, simple);
    let emitted = false;
    try {
      for await (const event of first) {
        if (!emitted && isRecord(event) && event.type === "error" && classifyGatewayFallback(event.error as never) === "alternative") {
          const alternative = alternativeModelFor(hosts, model, sessionId);
          if (alternative !== undefined) {
            const second = createGatewayInferenceStream(hosts, alternative, context, options, simple);
            for await (const nextEvent of second) outer.push(nextEvent);
            outer.end();
            return;
          }
        }
        emitted = true;
        outer.push(event);
        if (isRecord(event) && (event.type === "done" || event.type === "error")) {
          outer.end();
          return;
        }
      }
      outer.end();
    } catch {
      outer.end();
    }
  })();
  return outer;
}
