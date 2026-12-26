import type { TraceEvent } from "../../../peer/trace.js";

export interface NetworkTraceEntry {
  readonly peer: string;
  readonly event: TraceEvent;
}

export interface NetworkTraceView {
  readonly peers: readonly { readonly id: string; readonly name: string; readonly online: boolean }[];
  readonly events: readonly NetworkTraceEntry[];
}

export function heldByPeer(events: NetworkTraceView["events"]) {
  const holdings = new Map<string, Map<string, Extract<TraceEvent, { kind: "held" }>>>();
  for (const { peer, event } of events) {
    const held = holdings.get(peer);
    switch (event.kind) {
      case "held":
        if (held) held.set(event.item, event);
        else holdings.set(peer, new Map([[event.item, event]]));
        break;
      case "taken":
        for (const id of event.items) held?.delete(id);
        break;
      case "expired":
        held?.delete(event.item);
        break;
    }
  }
  return holdings;
}

export function hop({ peer, event }: NetworkTraceEntry): readonly [string, string] | undefined {
  switch (event.kind) {
    case "dial_failed":
    case "sent":
    case "retried": return [peer, event.to];
    case "handed_to_relay": return [peer, event.relay];
    case "delivered": return event.direction === "out" ? [peer, event.peer] : undefined;
    default: return undefined;
  }
}

export function itemIds(event: TraceEvent): readonly string[] {
  return "items" in event ? event.items : "item" in event && event.item !== null ? [event.item] : [];
}
