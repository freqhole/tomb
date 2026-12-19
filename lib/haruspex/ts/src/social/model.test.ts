import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createExtraCounter } from "../record/extra.js";
import {
  outboundRequestFromWire,
  outboundRequestSchema,
  outboundRequestToWire,
  pendingRequestFromWire,
  pendingRequestSchema,
  pendingRequestToWire,
  relayedOutcomeFromWire,
  relayedOutcomeToWire,
  relayedRequestFromWire,
  relayedRequestToWire,
} from "./model.js";

const peer = "ed25519-v1:" + "a".repeat(64);
const peer2 = "p256-v1:04" + "b".repeat(128);

const envelope = {
  id: "record-1",
  rev: 0,
  updated_at: 1,
  deleted_at: null,
  v: 1,
};

const pendingWire = {
  ...envelope,
  request_id: "request-1",
  from_node_id: peer,
  from_username: "alice",
  from_bio: "bio",
  from_avatar_data_url: "data:image/png;base64,aa",
  from_accent_color: null,
  received_at: 1,
  status: "pending",
  relayed_by: null,
  expires_at: 60001,
  message: null,
  via: null,
  vouched_by: null,
  ext: { other: { x: 1 } },
  extra: { future: true },
};

describe("social request and relay records", () => {
  it("round trips all shared record fixtures exactly", () => {
    const fixture = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/record/social-records.json", import.meta.url),
      "utf8",
    )) as Record<string, Record<string, unknown>>;

    const record = pendingRequestFromWire(fixture.pending);
    expect(record.requestId).toBe("request-1");
    expect(record.fromNodeId).toBe(peer);
    expect(pendingRequestToWire(record)).toEqual(fixture.pending);
    expect(outboundRequestToWire(outboundRequestFromWire(fixture.outbound))).toEqual(fixture.outbound);
    expect(relayedRequestToWire(relayedRequestFromWire(fixture.relayed_request))).toEqual(fixture.relayed_request);
    expect(relayedOutcomeToWire(relayedOutcomeFromWire(fixture.relayed_outcome))).toEqual(fixture.relayed_outcome);
  });

  it("preserves unknown top-level fields separately from payload and explicit bags", () => {
    const wire = {
      ...pendingWire,
      fromNodeId: "future value",
      future_field: { value: 42 },
      unknownFields: "also a wire field",
    };
    const record = pendingRequestFromWire(wire);
    expect(record.fromNodeId).toBe(peer);
    expect(record.extra).toEqual({ future: true });
    expect(record.unknownFields).toEqual({
      fromNodeId: "future value",
      future_field: { value: 42 },
      unknownFields: "also a wire field",
    });
    expect(pendingRequestToWire(record)).toEqual(wire);
    expect(() => pendingRequestToWire({
      ...record,
      unknownFields: { request_id: "replacement" },
    })).toThrow(/conflicts/);
    expect(() => pendingRequestToWire({
      ...record,
      unknownFields: { relayed_by: peer },
    })).toThrow(/conflicts/);
  });

  it("preserves special object keys without changing prototypes", () => {
    const special = JSON.parse('{"__proto__":{"future":true},"constructor":"value"}');
    const wire = JSON.parse(JSON.stringify(pendingWire));
    Object.defineProperty(wire, "__proto__", {
      value: { marker: true }, enumerable: true, configurable: true,
    });
    wire.extra = special;
    wire.ext = special;
    const record = pendingRequestFromWire(wire);
    expect(Object.getPrototypeOf(record.unknownFields)).toBe(Object.prototype);
    const encoded = pendingRequestToWire(record);
    expect(encoded).toEqual(wire);
    expect(Object.hasOwn(encoded, "__proto__")).toBe(true);
    expect(JSON.stringify(encoded.extra)).toBe(JSON.stringify(special));
    expect(JSON.stringify(encoded.ext)).toBe(JSON.stringify(special));
  });

  it("round trips all four record kinds", () => {
    const pending = pendingRequestFromWire(pendingWire);
    expect(pendingRequestToWire(pending)).toEqual(pendingWire);

    const outboundWire = {
      ...envelope,
      id: "request-1",
      to_node_id: peer,
      to_username: "bob",
      to_bio: "",
      to_avatar_data_url: "",
      to_accent_color: -42,
      sent_at: 2,
      expires_at: 70000,
      status: "accepted-pending-ack",
      ext: {},
      extra: {},
    };
    const outbound = outboundRequestFromWire(outboundWire);
    expect(outboundRequestToWire(outbound)).toEqual(outboundWire);

    const relayedWire = {
      ...envelope,
      request_id: "request-1",
      from_node_id: peer,
      from_username: "alice",
      from_bio: "",
      from_avatar_data_url: "",
      from_accent_color: null,
      to_node_id: peer2,
      requested_at: 2,
      expires_at: 70000,
      message: null,
      via: null,
      vouched_by: [peer],
      ext: {},
      extra: {},
    };
    const relayed = relayedRequestFromWire(relayedWire);
    expect(relayedRequestToWire(relayed)).toEqual(relayedWire);

    const outcomeWire = {
      ...envelope,
      request_id: "request-1",
      from_node_id: peer,
      resolver_node_id: peer2,
      outcome: "accepted",
      resolver_username: "bob",
      resolver_bio: "",
      resolver_avatar_data_url: "",
      resolver_accent_color: 123,
      resolved_at: 3,
      expires_at: 70000,
      ext: {},
      extra: {},
    };
    const outcome = relayedOutcomeFromWire(outcomeWire);
    expect(relayedOutcomeToWire(outcome)).toEqual(outcomeWire);
  });

  it("writes absent optional fields as null and bags as empty objects", () => {
    const pending = {
      ...envelope, request_id: "request-1", from_node_id: peer,
      from_username: "", from_bio: "", from_avatar_data_url: "",
      received_at: 1, status: "pending", future: "kept",
    };
    expect(pendingRequestToWire(pendingRequestFromWire(pending))).toEqual({
      ...pending, from_accent_color: null, relayed_by: null, expires_at: null,
      message: null, via: null, vouched_by: null, ext: {}, extra: {},
    });

    const outbound = {
      ...envelope, to_node_id: peer, to_username: "", to_bio: "",
      to_avatar_data_url: "", sent_at: 1, status: "pending",
    };
    expect(outboundRequestToWire(outboundRequestFromWire(outbound))).toEqual({
      ...outbound, to_accent_color: null, expires_at: null, ext: {}, extra: {},
    });

    const relayed = {
      ...envelope, request_id: "request-1", from_node_id: peer, from_username: "",
      from_bio: "", from_avatar_data_url: "", to_node_id: peer, requested_at: 1, expires_at: 2,
    };
    expect(relayedRequestToWire(relayedRequestFromWire(relayed))).toEqual({
      ...relayed, from_accent_color: null, message: null, via: null,
      vouched_by: null, ext: {}, extra: {},
    });

    const outcome = {
      ...envelope, request_id: "request-1", from_node_id: peer, resolver_node_id: peer,
      outcome: "rejected", resolver_username: "", resolver_bio: "", resolver_avatar_data_url: "",
      resolved_at: 1, expires_at: 2,
    };
    expect(relayedOutcomeToWire(relayedOutcomeFromWire(outcome))).toEqual({
      ...outcome, resolver_accent_color: null, ext: {}, extra: {},
    });
  });

  it("rejects empty or numeric ids and malformed peer keys", () => {
    expect(pendingRequestSchema().safeParse({ ...pendingWire, id: "" }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, id: 1 }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, request_id: "" }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, request_id: 1 }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, from_node_id: "not-a-key" }).success).toBe(false);
  });

  it("validates revision, version and timestamps without clamping", () => {
    for (const rev of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(pendingRequestSchema().safeParse({ ...pendingWire, rev }).success).toBe(false);
    }
    for (const timestamp of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(pendingRequestSchema().safeParse({ ...pendingWire, received_at: timestamp }).success).toBe(false);
    }
    expect(pendingRequestSchema().safeParse({ ...pendingWire, rev: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, updated_at: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, received_at: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, v: 0 }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, v: 0xffffffff }).success).toBe(true);
    expect(pendingRequestSchema().safeParse({ ...pendingWire, v: 0x100000000 }).success).toBe(false);
  });

  it("preserves unknown status and outcome strings", () => {
    const pending = pendingRequestFromWire({ ...pendingWire, status: "future-status" });
    expect(pending.status).toBe("future-status");
    expect(pendingRequestToWire(pending).status).toBe("future-status");

    const outcomeWire = {
      ...envelope,
      request_id: "request-1",
      from_node_id: peer,
      resolver_node_id: peer,
      outcome: "future-outcome",
      resolver_username: "bob",
      resolver_bio: "",
      resolver_avatar_data_url: "",
      resolved_at: 1,
      expires_at: 2,
    };
    const outcome = relayedOutcomeFromWire(outcomeWire);
    expect(outcome.outcome).toBe("future-outcome");
    expect(relayedOutcomeToWire(outcome).outcome).toBe("future-outcome");
  });

  it("reports byte and depth drops and never silently truncates", () => {
    const counter = createExtraCounter();
    const byteRecord = pendingRequestSchema(counter).parse({
      ...pendingWire,
      extra: { pad: "x".repeat(65527) },
    });
    expect(byteRecord.extra).toEqual({});
    expect(counter.reports).toContainEqual(expect.objectContaining({
      target: "extra",
      reason: "bytes",
    }));

    const depthCounter = createExtraCounter();
    let nested: unknown = 0;
    for (let i = 0; i < 9; i++) nested = [nested];
    const depthRecord = pendingRequestSchema(depthCounter).parse({
      ...pendingWire,
      ext: { pad: nested },
    });
    expect(depthRecord.ext).toEqual({});
    expect(depthCounter.reports).toContainEqual(expect.objectContaining({
      target: "ext",
      reason: "depth",
    }));
  });

  it("bounds and reports unmodeled wire fields on decoding and encoding", () => {
    const counter = createExtraCounter();
    const decoded = pendingRequestFromWire({
      ...pendingWire,
      large_future: "x".repeat(65536),
    }, counter);
    expect(decoded.unknownFields).toEqual({});
    expect(decoded.extra).toEqual(pendingWire.extra);
    expect(counter.reports).toHaveLength(1);
    expect(counter.reports[0]).toMatchObject({ target: "extra", reason: "bytes" });

    const encodeCounter = createExtraCounter();
    const record = pendingRequestFromWire(pendingWire);
    const wire = pendingRequestToWire({
      ...record,
      unknownFields: { future: "x".repeat(65536) },
      ext: { future: "x".repeat(65536) },
    }, encodeCounter);
    expect(wire).toEqual({ ...pendingWire, ext: {} });
    expect(encodeCounter.reports).toHaveLength(2);
    expect(encodeCounter.reports).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: "extra", reason: "bytes" }),
      expect.objectContaining({ target: "ext", reason: "bytes" }),
    ]));
    expect(() => pendingRequestFromWire({
      ...pendingWire,
      extra: { future: "x".repeat(65536) },
    })).toThrow(/extra exceeds bytes limit/);
    expect(() => pendingRequestToWire({
      ...record,
      ext: { future: "x".repeat(65536) },
    })).toThrow(/ext exceeds bytes limit/);
  });

  it("applies custom limits to explicit and unknown bags on decoding and encoding", () => {
    const large = { pad: "x".repeat(65527) };
    const wire = { ...pendingWire, ext: large, extra: large, pad: large.pad };
    expect(() => pendingRequestFromWire(wire)).toThrow(/exceeds bytes limit/);
    const options = { maxBytes: 65537 };
    const decoded = pendingRequestFromWire(wire, options);
    expect(decoded.ext).toEqual(large);
    expect(decoded.extra).toEqual(large);
    expect(decoded.unknownFields).toEqual(large);
    expect(pendingRequestToWire(decoded, options)).toEqual(wire);

    const smallWire = { ...pendingWire, ext: { pad: "abc" }, extra: {} };
    expect(() => pendingRequestFromWire(smallWire, { maxBytes: 12 })).toThrow(/ext exceeds bytes limit/);
    expect(pendingRequestFromWire(smallWire, { maxBytes: 13 }).ext).toEqual(smallWire.ext);

    const counter = createExtraCounter();
    const small = { maxBytes: 2, onDrop: counter.onDrop };
    const dropped = pendingRequestFromWire(wire, small);
    expect(dropped.ext).toEqual({});
    expect(dropped.extra).toEqual({});
    expect(dropped.unknownFields).toEqual({});
    expect(counter.reports.map(report => report.target)).toEqual(["ext", "extra", "extra"]);
    expect(pendingRequestToWire(decoded, small)).toEqual({ ...pendingWire, ext: {}, extra: {} });
    expect(() => pendingRequestFromWire({
      ...pendingWire, ext: { pad: [[[[[[[[0]]]]]]]] },
    }, options)).toThrow(/ext exceeds depth limit/);
    expect(() => pendingRequestSchema({ maxBytes: Infinity })).toThrow(RangeError);
    expect(() => pendingRequestSchema({ maxBytes: -1 })).toThrow(RangeError);
    expect(() => pendingRequestSchema({ maxBytes: 0.5 })).toThrow(RangeError);
    expect(() => pendingRequestSchema({ maxBytes: Number.MAX_SAFE_INTEGER + 1 })).toThrow(RangeError);
    expect(() => pendingRequestSchema({ maxBytes: NaN })).toThrow(RangeError);
  });

  it("uses custom bounds for each social record schema", () => {
    const fixture = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/record/social-records.json", import.meta.url),
      "utf8",
    )) as Record<string, Record<string, unknown>>;
    const large = { pad: "x".repeat(65527) };
    const cases = [
      [pendingRequestFromWire, fixture.pending],
      [outboundRequestFromWire, fixture.outbound],
      [relayedRequestFromWire, fixture.relayed_request],
      [relayedOutcomeFromWire, fixture.relayed_outcome],
    ] as const;
    for (const [decode, base] of cases) {
      const wire = { ...base, ext: large };
      expect(decode({ ...base, ext: { pad: "x".repeat(65526) } }).ext)
        .toEqual({ pad: "x".repeat(65526) });
      expect(() => decode(wire)).toThrow(/ext exceeds bytes limit/);
      expect(decode(wire, { maxBytes: 65537 }).ext).toEqual(large);
    }
  });

  it("surfaces non-JSON bag errors instead of reporting a size drop", () => {
    const counter = createExtraCounter();
    expect(() => pendingRequestFromWire({
      ...pendingWire,
      extra: { invalid: undefined },
    }, counter)).toThrow("value is not JSON");
    expect(counter.dropped).toBe(0);
  });

  it("validates mutated records before encoding", () => {
    const pending = pendingRequestFromWire(pendingWire);
    for (const changes of [
      { id: "" },
      { id: 1 },
      { rev: -1 },
      { updated_at: 1.5 },
      { deleted_at: undefined },
      { receivedAt: Number.MAX_SAFE_INTEGER + 1 },
      { fromNodeId: "invalid" },
      { vouchedBy: [peer, "invalid"] },
      { fromAccentColor: 1.5 },
      { extra: [] },
      { unknownFields: [] },
    ]) {
      expect(() => pendingRequestToWire(Object.assign({ ...pending }, changes))).toThrow();
    }

    const outbound = outboundRequestFromWire({
      ...envelope, to_node_id: peer, to_username: "", to_bio: "",
      to_avatar_data_url: "", sent_at: 1, status: "pending",
    });
    expect(() => outboundRequestToWire(Object.assign(outbound, { sentAt: -1 }))).toThrow();
    const relayed = relayedRequestFromWire({
      ...envelope, request_id: "request-1", from_node_id: peer, from_username: "",
      from_bio: "", from_avatar_data_url: "", to_node_id: peer, requested_at: 1, expires_at: 2,
    });
    expect(() => relayedRequestToWire(Object.assign(relayed, { toNodeId: "bad" }))).toThrow();
    const outcome = relayedOutcomeFromWire({
      ...envelope, request_id: "request-1", from_node_id: peer, resolver_node_id: peer,
      outcome: "accepted", resolver_username: "", resolver_bio: "", resolver_avatar_data_url: "",
      resolved_at: 1, expires_at: 2,
    });
    expect(() => relayedOutcomeToWire(Object.assign(outcome, { outcome: 123 }))).toThrow();
  });

  it("accepts exact safe timestamp and revision maximum", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(outboundRequestSchema().parse({
      ...envelope,
      id: "request-1",
      rev: max,
      updated_at: max,
      to_node_id: peer,
      to_username: "",
      to_bio: "",
      to_avatar_data_url: "",
      sent_at: max,
      expires_at: max,
      status: "pending",
    }).sentAt).toBe(max);
  });
});
