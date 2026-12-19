import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  outboundRequestFromWire,
  outboundRequestToWire,
  pendingRequestFromWire,
  pendingRequestSchema,
  pendingRequestToWire,
  relayedOutcomeFromWire,
  relayedOutcomeToWire,
  relayedRequestFromWire,
  relayedRequestToWire,
} from "./model.js";

const peer = `ed25519-v1:${"a".repeat(64)}`;
const peer2 = `ed25519-v1:${"b".repeat(64)}`;
const fixture = <T>(name: string): T => JSON.parse(readFileSync(
  new URL(name, import.meta.url),
  "utf8",
)) as T;

describe("social request and relay records", () => {
  it("round trips all canonical party records", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../rust/fixtures/social/party-records.json",
    );
    expect(pendingRequestToWire(pendingRequestFromWire(records.pending))).toEqual(records.pending);
    expect(outboundRequestToWire(outboundRequestFromWire(records.outbound))).toEqual(records.outbound);
    expect(relayedRequestToWire(relayedRequestFromWire(records.relayed_request)))
      .toEqual(records.relayed_request);
    expect(relayedOutcomeToWire(relayedOutcomeFromWire(records.relayed_outcome)))
      .toEqual(records.relayed_outcome);
  });

  it("converts shipped flat records through PartyRef and presentation v1", () => {
    const legacy = fixture<Record<string, Record<string, unknown>>>(
      "../../../rust/fixtures/record/social-records.json",
    );
    const pending = pendingRequestFromWire(legacy.pending);
    expect(pending.from).toEqual({
      key: peer,
      card: {
        display_name: "a",
        bio: "",
        ext: { presentation: { v: 1, accent: null } },
      },
    });
    expect(pendingRequestToWire(pending)).toMatchObject({
      from: pending.from,
      ext: { other: { x: 1 } },
      extra: { future: true },
    });
    expect(pendingRequestToWire(pending)).not.toHaveProperty("from_accent_color");

    const outbound = outboundRequestFromWire(legacy.outbound);
    expect(outbound.to.card?.display_name).toBe("b");
    const relayed = relayedRequestFromWire(legacy.relayed_request);
    expect(relayed.from.card?.ext).toEqual({ presentation: { v: 1, accent: -1 } });
    const outcome = relayedOutcomeFromWire(legacy.relayed_outcome);
    expect(outcome.resolver.card?.display_name).toBe("b");
    expect(outcome.resolver.card?.ext).toEqual({ presentation: { v: 1, accent: null } });

    const mixed = pendingRequestFromWire({
      ...legacy.pending,
      from: { key: peer2, card: { ext: {} } },
    });
    expect(mixed.from.key).toBe(peer2);
    expect(mixed.unknownFields).not.toHaveProperty("from_username");
  });

  it("preserves unknown fields, unknown namespaces, and higher extension versions", () => {
    const record = pendingRequestFromWire({
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer },
      received_at: 1,
      status: "pending",
      ext: {
        future_owner: { v: 1, kept: true },
        loam: { v: 1, opaque: { keep: true } },
        presentation: { v: 2, future: true },
      },
      extra: {},
      future_field: { kept: true },
    });
    expect(record.unknownFields).toEqual({ future_field: { kept: true } });
    const wire = pendingRequestToWire(record);
    expect(wire.ext).toEqual({
      future_owner: { v: 1, kept: true },
      loam: { v: 1, opaque: { keep: true } },
      presentation: { v: 2, future: true },
    });
    expect(wire.future_field).toEqual({ kept: true });
  });

  it("rejects malformed peer keys and invalid presentation v1 values", () => {
    const wire = {
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer, card: { ext: { presentation: { v: 1, accent: 1.5 } } } },
      received_at: 1,
      status: "pending",
      ext: {},
      extra: {},
    };
    expect(pendingRequestSchema().safeParse(wire).success).toBe(false);
    expect(pendingRequestSchema().safeParse({
      ...wire,
      from: { key: "not-a-peer-key" },
    }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({
      ...wire,
      from: { key: peer, card: { display_name: "\u202e" } },
    }).success).toBe(false);
  });

  it("applies explicit custom limits to record and profile extension bags", () => {
    const large = { pad: "x".repeat(65_527) };
    const wire = {
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer, card: { ext: large } },
      received_at: 1,
      status: "pending",
      ext: {},
      extra: large,
      future_body: "x".repeat(65_527),
    };
    const dropped = pendingRequestFromWire(wire);
    expect(dropped.from.card?.ext).toEqual({});
    expect(dropped.extra).toEqual({});
    expect(dropped.unknownFields).toEqual({});
    const decoded = pendingRequestFromWire(wire, { maxBytes: 70_000 });
    expect(decoded.from.card?.ext).toEqual(large);
    expect(decoded.extra).toEqual(large);
    expect(decoded.unknownFields).toEqual({ future_body: "x".repeat(65_527) });
    expect(pendingRequestToWire(decoded, { maxBytes: 70_000 })).toMatchObject({
      from: { card: { ext: large } },
      extra: large,
      future_body: "x".repeat(65_527),
    });
  });
});
