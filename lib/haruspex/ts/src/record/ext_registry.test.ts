import { describe, expect, it } from "vitest";
import { DEFAULT_RECORD_LIMITS } from "./extra.js";
import { createExtRegistry } from "./ext_registry.js";
import { TEST_EXTENSION } from "./test-extension.fixture.js";

describe("extension registry", () => {
  it("uses one presentation spec registration and preserves unknown or future namespaces", () => {
    const registry = createExtRegistry();
    expect(registry.namespaces()).toEqual(["presentation"]);

    const ext = {
      presentation: { v: 2, future: true },
      "other-owner": { v: 1, keep: true },
      loam: { v: 1, opaque: { keep: true } },
    };
    expect(() => registry.validate("social.profile_card", ext, DEFAULT_RECORD_LIMITS)).not.toThrow();
    expect(ext.presentation).toEqual({ v: 2, future: true });
    expect(ext["other-owner"]).toEqual({ v: 1, keep: true });
    expect(ext.loam).toEqual({ v: 1, opaque: { keep: true } });
  });

  it("validates the shipped presentation v1 carriage", () => {
    const registry = createExtRegistry();
    expect(() => registry.validate("social.profile_card", {
      presentation: { v: 1, accent: 42 },
    }, DEFAULT_RECORD_LIMITS)).not.toThrow();
    expect(() => registry.validate("social.outcome", {
      presentation: { v: 1, accent: 42 },
    }, DEFAULT_RECORD_LIMITS)).toThrow(/cannot be carried/);
  });

  it("registers and enforces a separate extension specification", () => {
    const registry = createExtRegistry();
    registry.register(TEST_EXTENSION);

    expect(registry.get("test-extension")).toBe(TEST_EXTENSION);
    expect(() => registry.register(TEST_EXTENSION)).toThrow(/already registered/);
    expect(() => registry.validate("test.record", {
      "test-extension": { v: 1, label: "ok" },
    }, DEFAULT_RECORD_LIMITS)).not.toThrow();
    expect(() => registry.validate("other.record", {
      "test-extension": { v: 1, label: "ok" },
    }, DEFAULT_RECORD_LIMITS)).toThrow(/cannot be carried/);
    expect(() => registry.validate("test.record", {
      "test-extension": { v: 1, label: 3 },
    }, DEFAULT_RECORD_LIMITS)).toThrow(/invalid extension value/);
    expect(() => registry.validate("test.record", {
      "test-extension": { v: 1, label: "x".repeat(32) },
    }, DEFAULT_RECORD_LIMITS)).toThrow(/exceeds limits/);
    expect(() => registry.validate("other.record", {
      "test-extension": { v: 2, future: true },
    }, DEFAULT_RECORD_LIMITS)).not.toThrow();
  });
});
