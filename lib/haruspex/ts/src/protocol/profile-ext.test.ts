import { describe, expect, it } from "vitest";

import {
  decodeFriendzMessage,
  decodeFriendzMessageTolerant,
  decodeMessage,
  decodeMessageTolerant,
  encodeFriendzMessageToJson,
  encodeMessage,
  type FriendzMessage,
} from "./codec.js";
import { CoreMessageSchema } from "./messages.js";

const profiles = [
  { type: "profile-response", v: 1, username: "alice", bio: "", avatarDataUrl: "" },
  { type: "identity-update", v: 1, nodeId: "node-1" },
  { type: "friend-request", v: 1, fromNodeId: "node-1", fromUsername: "alice" },
  { type: "friend-accept", v: 1, fromNodeId: "node-1", fromUsername: "alice" },
  { type: "knock-request", v: 1, knockId: "knock-1", nodeId: "node-1", message: "", scope: { kind: "browse" } },
] as const;

function nestedArrays(count: number): unknown {
  let value: unknown = 0;
  for (let i = 0; i < count; i++) value = [value];
  return value;
}

describe.each(profiles)("$type profile extensions", base => {
  it("round-trips explicit namespace data through the codec", () => {
    const ext = JSON.parse('{"skein":{"v":1,"values":[null,true,3,"é",{"x":"y"}]},"__proto__":{"own":true}}');
    const raw = { ...base, ext };
    const decoded = decodeFriendzMessage(raw);
    expect(decoded).toEqual({ kind: "core", message: raw });
    expect(decodeMessage(encodeMessage(decoded))).toEqual(decoded);
    expect(decodeMessageTolerant(encodeMessage(decoded))).toEqual({ kind: "message", message: decoded });
    expect(encodeFriendzMessageToJson(decoded).ext).toEqual(ext);
  });

  it("leaves missing, undefined, and null extensions absent on the wire", () => {
    for (const raw of [base, { ...base, ext: undefined }, { ...base, ext: null }]) {
      const decoded = decodeFriendzMessage(raw);
      expect(encodeFriendzMessageToJson(decoded).ext).toBeUndefined();
      expect(JSON.parse(new TextDecoder().decode(encodeMessage(decoded)))).toEqual(base);
      const bytes = new TextEncoder().encode(JSON.stringify(raw));
      expect(JSON.parse(new TextDecoder().decode(encodeMessage(decodeMessage(bytes))))).toEqual(base);
    }
    const nullMessage = { kind: "core", message: { ...base, ext: null } } as unknown as FriendzMessage;
    expect(encodeFriendzMessageToJson(nullMessage)).toEqual(base);
  });

  it("accepts exact compact UTF-8 byte and container-depth limits", () => {
    const byteBoundary = { pad: `${"x".repeat(65524)}é` };
    const depthBoundary = { pad: nestedArrays(7) };
    for (const ext of [byteBoundary, depthBoundary, {}]) {
      const decoded = decodeFriendzMessage({ ...base, ext });
      expect(decodeMessage(encodeMessage(decoded))).toEqual(decoded);
    }
  });

  it("rejects oversized and overly deep extensions on all codec paths", () => {
    for (const ext of [
      { pad: `${"x".repeat(65525)}é` },
      { pad: nestedArrays(8) },
    ]) {
      const raw = { ...base, ext };
      const bytes = new TextEncoder().encode(JSON.stringify(raw));
      expect(() => CoreMessageSchema.parse(raw)).toThrow();
      expect(() => decodeFriendzMessage(raw)).toThrow();
      expect(() => decodeFriendzMessageTolerant(raw)).toThrow();
      expect(() => decodeMessage(bytes)).toThrow();
      expect(() => decodeMessageTolerant(bytes)).toThrow();
      expect(() => encodeMessage({ kind: "core", message: raw } as FriendzMessage)).toThrow();
    }
  });

  it("rejects non-JSON values and non-object extension roots", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sparse = new Array(1);
    for (const ext of [
      [], "text", 42, true, new Date(), { x: undefined }, { x: NaN },
      { x: Infinity }, { x: 1n }, { x: () => 1 }, { x: Symbol("x") },
      { x: sparse }, { x: cycle }, { x: "\ud800" },
    ]) {
      const raw = { ...base, ext };
      expect(() => decodeFriendzMessage(raw)).toThrow();
      expect(() => encodeMessage({ kind: "core", message: raw } as FriendzMessage)).toThrow();
    }
  });

  it("rejects malformed extension roots arriving as JSON bytes", () => {
    for (const ext of [[], "text", 42, true]) {
      const bytes = new TextEncoder().encode(JSON.stringify({ ...base, ext }));
      expect(() => decodeMessage(bytes)).toThrow();
      expect(() => decodeMessageTolerant(bytes)).toThrow();
    }
    expect(() => decodeMessage(new TextEncoder().encode('{"type":"identity-update","ext":NaN}'))).toThrow();
  });

  it("preserves safe integers and fractions, but rejects unsafe integers", () => {
    const ext = { namespace: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1.5, -2.25] };
    const decoded = decodeFriendzMessage({ ...base, ext });
    expect(decodeMessage(encodeMessage(decoded))).toEqual(decoded);

    for (const number of [Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, 1e100]) {
      const raw = { ...base, ext: { namespace: [{ nested: number }] } };
      const bytes = new TextEncoder().encode(JSON.stringify(raw));
      expect(() => CoreMessageSchema.parse(raw)).toThrow();
      expect(() => decodeFriendzMessage(raw)).toThrow();
      expect(() => decodeMessage(bytes)).toThrow();
      expect(() => encodeMessage({ kind: "core", message: raw } as FriendzMessage)).toThrow();
    }

    const wire = `${JSON.stringify(base).slice(0, -1)},"ext":{"n":9007199254740993}}`;
    expect(() => decodeMessage(new TextEncoder().encode(wire))).toThrow();
  });

  it("reports future versions as unsupported before validating extensions", () => {
    for (const ext of [
      [], { pad: "x".repeat(65527) }, { pad: nestedArrays(8) }, { n: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const raw = { ...base, v: 2, ext };
      const outcome = {
        kind: "unsupported",
        unsupported: { messageType: base.type, reason: "version", v: 2 },
      };
      expect(decodeFriendzMessageTolerant(raw)).toEqual(outcome);
      expect(decodeMessageTolerant(new TextEncoder().encode(JSON.stringify(raw)))).toEqual(outcome);
    }
  });
});
