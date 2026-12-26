import { describe, expect, it } from "vitest";

import { CORE_MESSAGE_TYPES, getKindEntry, KINDS, isRequestType, type KindEntry } from "./messages.js";
import {
  decodeMessageTolerant,
  decodeMessageWithRegistry,
  decodeWithRegistry,
  encodeMessageWithRegistry,
  encodeWithRegistry,
  FrameReader,
  frameMessageWithRegistry,
} from "./codec.js";
import { buildUnsupportedReply } from "./tolerant.js";
import { isRequestWithRegistry } from "./registry.js";
import { PROBE, type Probe } from "./kinds/test-kind.js";
import { OTHER, type Other } from "./kinds/test-other.js";

const EXTRA: readonly KindEntry<Probe | Other>[] = [PROBE, OTHER];

describe("protocol kind registry", () => {
  it("covers every existing core message exactly once", () => {
    expect(KINDS.map((kind) => kind.ty)).toEqual(CORE_MESSAGE_TYPES);
    expect(new Set(CORE_MESSAGE_TYPES).size).toBe(CORE_MESSAGE_TYPES.length);
    expect(CORE_MESSAGE_TYPES).toHaveLength(19);
    expect(KINDS.every((kind) => typeof kind.decode === "function" && typeof kind.encode === "function")).toBe(true);
  });

  it("decodes and encodes a registered kind through its family entry", () => {
    const kind = getKindEntry("profile-request");
    expect(kind).toBeDefined();
    if (!kind) throw new Error("profile-request is not registered");
    const message = kind.decode({ type: "profile-request", v: 1 });
    expect(kind.encode(message)).toEqual({ type: "profile-request", v: 1 });
    expect(kind.request).toBe(true);
    expect(kind.max_v).toBe(1);
    expect(isRequestType("hello")).toBe(true);
    expect(isRequestType("profile-response")).toBe(false);
  });

  it("dispatches a separate kind alongside the shipped core", () => {
    const outcome = decodeWithRegistry({ type: "registry-probe", text: "hello" }, EXTRA);
    expect(outcome).toEqual({
      kind: "message",
      message: { kind: "core", message: { type: "registry-probe", v: 1, text: "hello" } },
    });
    if (outcome.kind !== "message") throw new Error("expected registered message");
    const encoded = encodeWithRegistry(outcome.message, EXTRA);
    expect(encoded).toEqual({ type: "registry-probe", v: 1, text: "hello" });
    expect(decodeWithRegistry(encoded, EXTRA)).toEqual(outcome);
    expect(isRequestWithRegistry("registry-probe", EXTRA)).toBe(true);

    const other = { type: "registry-other", v: 1, count: 3 };
    const otherOutcome = decodeWithRegistry(other, EXTRA);
    if (otherOutcome.kind !== "message") throw new Error("expected second registered kind");
    expect(encodeWithRegistry(otherOutcome.message, EXTRA)).toEqual(other);

    const core = { type: "profile-request", v: 1 };
    const shipped = decodeWithRegistry(core, EXTRA);
    if (shipped.kind !== "message") throw new Error("expected shipped message");
    expect(encodeWithRegistry(shipped.message, EXTRA)).toEqual(core);
  });

  it("round-trips the separate kind through the byte and frame codec", () => {
    const outcome = decodeWithRegistry({ type: "registry-probe", text: "hello" }, EXTRA);
    if (outcome.kind !== "message") throw new Error("expected registered message");
    const bytes = encodeMessageWithRegistry(outcome.message, EXTRA);
    expect(decodeMessageWithRegistry(bytes, EXTRA)).toEqual(outcome);
    expect(decodeMessageTolerant(bytes).kind).toBe("unsupported");
    const frame = frameMessageWithRegistry(outcome.message, EXTRA);
    expect(new DataView(frame.buffer, frame.byteOffset).getUint32(0, false)).toBe(bytes.length);
    expect(frame.subarray(4)).toEqual(bytes);
    const reader = new FrameReader(EXTRA);
    expect(reader.push(frame.subarray(0, 3))).toEqual([]);
    expect(reader.push(frame.subarray(3))).toEqual([outcome.message]);
  });

  it("checks versions, malformed messages, unknowns, and collisions", () => {
    const future = decodeWithRegistry({ type: "registry-probe", v: 2, text: "hi" }, EXTRA);
    expect(future).toEqual({
      kind: "unsupported",
      unsupported: { messageType: "registry-probe", reason: "version", v: 2 },
    });
    if (future.kind !== "unsupported") throw new Error("expected unsupported");
    expect(buildUnsupportedReply(future.unsupported, EXTRA)?.code).toBe("unsupported");
    expect(() => decodeWithRegistry({ type: "registry-probe", text: 3 }, EXTRA)).toThrow();
    expect(decodeWithRegistry({ type: "unknown" }, EXTRA).kind).toBe("unsupported");
    expect(decodeWithRegistry({ type: "app:message" }, EXTRA).kind).toBe("message");
    const namespaced: KindEntry<{ type: string }> = {
      ty: "app:probe", request: false, max_v: 1, decode: (value) => value as { type: string }, encode: (message) => message,
    };
    expect(decodeWithRegistry({ type: "app:probe", text: "hi" }, [namespaced])).toEqual({
      kind: "message",
      message: { kind: "core", message: { type: "app:probe", text: "hi" } },
    });
    expect(decodeWithRegistry({ type: "app:other" }, [namespaced])).toEqual({
      kind: "message",
      message: { kind: "app-extension", messageType: "app:other", payload: { type: "app:other" } },
    });
    expect(() => decodeWithRegistry({ type: "profile-request" }, [{ ...namespaced, ty: "haruspex:probe" }])).toThrow();
    expect(() => decodeWithRegistry({ type: "profile-request" }, [PROBE, PROBE])).toThrow();
    expect(() => decodeWithRegistry(
      { type: "profile-request" },
      [{ ...PROBE, ty: "profile-request" }],
    )).toThrow();
    expect(() => decodeWithRegistry(
      { type: "registry-probe" },
      [{ ...PROBE, max_v: 256 }],
    )).toThrow();
    expect(() => decodeWithRegistry(
      { type: "registry-probe", text: "hi" },
      [{ ...PROBE, decode: () => ({ type: "wrong", v: 1, text: "hi" }) as unknown as Probe }],
    )).toThrow("wrong type");
    const probe = { kind: "core" as const, message: { type: "registry-probe" as const, v: 1, text: "hi" } };
    expect(() => encodeWithRegistry(
      probe,
      [{ ...PROBE, encode: () => ({ type: "wrong", v: 1, text: "hi" }) as unknown as Probe }],
    )).toThrow("wrong type");
  });
});
