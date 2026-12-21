import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_RECORD_LIMITS } from "./extra.js";
import { createExtRegistry } from "./ext_registry.js";
import { presentationFromExt } from "./presentation.js";
import { TEST_EXTENSION } from "../testing/record/test-extension.fixture.js";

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

  it("preserves shared future versions without accepting unsafe versions", () => {
    const cases: Array<{ name: string; value: Record<string, unknown>; valid: boolean }> = JSON.parse(
      readFileSync(new URL("../../../rust/fixtures/record/registry-parity.json", import.meta.url), "utf8"),
    );
    const registry = createExtRegistry();
    for (const { value, valid } of cases) {
      const ext = { presentation: value };
      if (valid) {
        expect(() => registry.validate("other.kind", ext, DEFAULT_RECORD_LIMITS)).not.toThrow();
      } else {
        expect(() => registry.validate("other.kind", ext, DEFAULT_RECORD_LIMITS)).toThrow();
      }
      expect(ext.presentation).toEqual(value);
    }
  });

  it("measures known extension sizes as canonical JSON", () => {
    const registry = createExtRegistry();
    registry.register({
      namespace: "number-test",
      owner: "tests",
      version: 1,
      carriageKinds: ["test.record"],
      maxBytes: 17,
      validateV1: () => true,
    });
    const ext = { "number-test": JSON.parse('{"v":1,"value":1.0}') };
    expect(() => registry.validate("test.record", ext, { maxBytes: 17, maxDepth: 8 }))
      .not.toThrow();
    expect(() => registry.validate("test.record", ext, { maxBytes: 16, maxDepth: 8 }))
      .toThrow();
  });

  it("only exposes semantically valid presentation v1", () => {
    expect(presentationFromExt({ presentation: { v: 1, accent: 42 } }))
      .toEqual({ v: 1, accent: 42 });
    for (const accent of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(presentationFromExt({ presentation: { v: 1, accent } })).toBeUndefined();
    }
    expect(presentationFromExt({ presentation: { v: 2, accent: 42 } })).toBeUndefined();
    expect(presentationFromExt(Object.create({ presentation: { v: 1, accent: 42 } })))
      .toBeUndefined();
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
