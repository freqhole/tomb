import { expect, it } from "vitest";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { cast } from "../../../testing/peer/cast.js";
import { heldByPeer, hop, type NetworkTraceEntry } from "./trace-view.js";

it("keeps copies at distinct relays until each relay emits its own take or expiry", () => {
  const { fritzi, nancy, rollo, sluggo } = cast;
  const at = UnixMillisSchema.parse(0);
  const item = "request-id";
  const hold = { kind: "held", at, item, target: sluggo.key, from: nancy.key } as const;
  const events: NetworkTraceEntry[] = [
    { peer: rollo.key, event: hold },
    { peer: fritzi.key, event: hold },
    { peer: nancy.key, event: { kind: "expired", at, item } },
    { peer: rollo.key, event: { kind: "delivered", at, items: [item], direction: "out", peer: sluggo.key } },
  ];
  expect(heldByPeer(events).get(rollo.key)?.has(item)).toBe(true);
  events.push({ peer: rollo.key, event: { kind: "taken", at, items: [item], peer: sluggo.key } });
  expect(heldByPeer(events).get(rollo.key)?.has(item)).toBe(false);
  expect(heldByPeer(events).get(fritzi.key)?.has(item)).toBe(true);
  events.push({ peer: fritzi.key, event: { kind: "expired", at, item } });
  expect(heldByPeer(events).get(fritzi.key)?.has(item)).toBe(false);
});

it("draws one hop for a relay delivery observed from both ends", () => {
  const { rollo, sluggo } = cast;
  const event = { kind: "delivered", at: UnixMillisSchema.parse(0), items: ["item"] } as const;
  expect(hop({ peer: rollo.key, event: { ...event, direction: "out", peer: sluggo.key } })).toEqual([rollo.key, sluggo.key]);
  expect(hop({ peer: sluggo.key, event: { ...event, direction: "in", peer: rollo.key } })).toBeUndefined();
});
