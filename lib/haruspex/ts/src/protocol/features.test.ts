import { describe, expect, it } from "vitest";

import {
  FeaturesSchema,
  HARUSPEX_FEATURES,
  negotiate,
  NO_FEATURES,
  peerRelays,
  RELAY_FEATURE,
} from "./features.js";

describe("negotiate", () => {
  it("intersects feature names and chooses the lower version", () => {
    const agreed = negotiate(
      { "test:alpha": 3, "test:beta": 1, "test:local": 4 },
      { "test:alpha": 2, "test:beta": 5, "test:remote": 6 },
    );

    expect(agreed.features).toEqual({ "test:alpha": 2, "test:beta": 1 });
    expect(agreed.supports("test:alpha")).toBe(2);
    expect(agreed.supports("test:beta")).toBe(1);
    expect(agreed.supports("test:local")).toBeUndefined();
    expect(agreed.supports("missing")).toBeUndefined();
  });

  it("treats missing maps as no features", () => {
    expect(negotiate().features).toEqual({});
    expect(negotiate({ "test:alpha": 1 }).supports("test:alpha")).toBeUndefined();
    expect(negotiate(undefined, { "test:alpha": 1 }).features).toEqual({});
    expect(NO_FEATURES.features).toEqual({});
    expect(NO_FEATURES.supports("test:alpha")).toBeUndefined();
  });

  it("uses own properties only and safely handles prototype-like names", () => {
    const inherited = Object.create({ inherited: 2 }) as Record<string, number>;
    Object.defineProperty(inherited, "constructor", { value: 3, enumerable: true });
    inherited["__proto__"] = 4;
    const agreed = negotiate(inherited, {
      constructor: 2,
      inherited: 1,
      "__proto__": 3,
    });

    expect(agreed.supports("inherited")).toBeUndefined();
    expect(agreed.supports("constructor")).toBe(2);
    expect(agreed.supports("__proto__")).toBeUndefined();
    expect(Object.getPrototypeOf(agreed.features)).toBe(Object.prototype);
  });
});

describe("FeaturesSchema", () => {
  it("returns an empty feature map for non-plain objects", () => {
    expect(FeaturesSchema.parse(null)).toEqual({});
    expect(FeaturesSchema.parse([])).toEqual({});
    expect(FeaturesSchema.parse("features")).toEqual({});
    expect(FeaturesSchema.parse(new Map([["test:alpha", 1]]))).toEqual({});
  });

  it("keeps only valid positive u32 entries and drops __proto__", () => {
    const input = JSON.parse(
      '{"relay":1,"maximum":4294967295,"zero":0,"negative":-1,"fraction":1.5,"text":"1","":"empty","__proto__":9}',
    );
    expect(FeaturesSchema.parse(input)).toEqual({
      relay: 1,
      maximum: 4294967295,
    });
  });

  describe("relay feature", () => {
    it("advertises relay version one", () => {
      expect(RELAY_FEATURE).toBe("relay");
      expect(HARUSPEX_FEATURES).toEqual({ relay: 1 });
    });

    it("reports relay support only when the agreed set contains relay", () => {
      expect(peerRelays(negotiate(HARUSPEX_FEATURES, { relay: 1 }))).toBe(true);
      expect(peerRelays(negotiate(HARUSPEX_FEATURES, { relay: 5 }))).toBe(true);
      expect(peerRelays(negotiate(HARUSPEX_FEATURES, undefined))).toBe(false);
      expect(peerRelays(negotiate(HARUSPEX_FEATURES, { "test:alpha": 1 }))).toBe(false);
    });
  });
});
