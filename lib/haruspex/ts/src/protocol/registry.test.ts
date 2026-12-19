import { describe, expect, it } from "vitest";

import { CORE_MESSAGE_TYPES, getKindEntry, KINDS, isRequestType } from "./messages.js";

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
});
