import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validRequestIntro } from "../request/wire.js";

import {
  validateAvatar,
  validateBio,
  validateDisplayName,
  validateHandle,
  ProfileRules,
  PROFILE_AVATAR_MAX_BYTES,
  evaluateProfileDisclosure,
} from "./profile.js";

interface Case {
  name: string;
  kind: "display_name" | "bio" | "avatar" | "handle";
  value: string;
  accepted: boolean;
  normalized: string | null;
}

describe("shared profile rules fixtures", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/profile/validators.json", import.meta.url),
    "utf8",
  )) as Case[];

  it.each(cases)("$name", (testCase) => {
    const result =
      testCase.kind === "display_name" ? validateDisplayName(testCase.value) :
      testCase.kind === "bio" ? validateBio(testCase.value) :
      testCase.kind === "avatar" ? validateAvatar(testCase.value) :
      validateHandle(testCase.value);
    expect(result.ok).toBe(testCase.accepted);
    if (testCase.accepted && testCase.normalized !== null) {
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toBe(testCase.normalized);
    }
  });

  const textLimits = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/profile/text-limits.json", import.meta.url), "utf8",
  )) as Array<{ name: string; kind: "bio" | "intro"; unit: string; repeat: number; suffix: string; accepted: boolean }>;
  it.each(textLimits)("$name", ({ kind, unit, repeat, suffix, accepted }) => {
    const text = unit.repeat(repeat) + suffix;
    if (kind === "bio") {
      expect(new ProfileRules().validateBio(text)).toMatchObject(accepted ? { ok: true, value: text } : { ok: false });
    } else {
      expect(validRequestIntro(text)).toBe(accepted);
    }
  });

  it("matches shared profile extension disclosure cases", () => {
    const cases = JSON.parse(readFileSync(
      new URL("../../../../rust/fixtures/profile/disclosure.json", import.meta.url),
      "utf8",
    )) as Array<{
      name: string;
      policy: unknown;
      facts: unknown;
      allowed: unknown;
      expected: { fields?: string[]; matched_rule_index?: number | null; error?: boolean };
    }>;
    for (const testCase of cases) {
      const result = evaluateProfileDisclosure(testCase.policy, testCase.facts, testCase.allowed);
      const actual = result.ok
        ? { fields: result.value.fields, matched_rule_index: result.value.matchedRuleIndex }
        : { error: true };
      expect(actual, testCase.name).toEqual(testCase.expected);
    }
  });

  it("matches shared profile limit cases", () => {
    const cases = JSON.parse(readFileSync(
      new URL("../../../../rust/fixtures/profile/limits.json", import.meta.url),
      "utf8",
    )) as Array<{
      name: string;
      limits: [number, number, number, number];
      kind: "display_name" | "bio" | "avatar";
      value: string;
      accepted: boolean;
    }>;
    for (const testCase of cases) {
      let accepted = false;
      try {
        const rules = new ProfileRules(...testCase.limits);
        accepted = testCase.kind === "display_name"
          ? rules.validateDisplayName(testCase.value).ok
          : testCase.kind === "bio"
            ? rules.validateBio(testCase.value).ok
            : rules.validateAvatar(testCase.value).ok;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      expect(accepted, testCase.name).toBe(testCase.accepted);
    }
  });

  it("rejects unpaired UTF-16 surrogates while counting valid pairs as one character", () => {
    expect(validateDisplayName("\ud800").ok).toBe(false);
    expect(validateBio("\udc00").ok).toBe(false);
    expect(validateAvatar("data:\ud800;base64,AA==").ok).toBe(false);
    expect(validRequestIntro("\ud800")).toBe(false);
    expect(new ProfileRules(1).validateDisplayName("\ud83d\ude00").ok).toBe(true);
  });

  it("accepts an avatar at the byte cap and rejects one byte over", () => {
    const prefix = "data:abc;base64,";
    const avatar = prefix + "AAAA".repeat((PROFILE_AVATAR_MAX_BYTES - prefix.length) / 4);
    expect(new TextEncoder().encode(avatar).length).toBe(PROFILE_AVATAR_MAX_BYTES);
    expect(validateAvatar(avatar)).toEqual({ ok: true, value: undefined });
    expect(validateAvatar(`${avatar}x`)).toEqual({ ok: false, error: "avatar_too_large" });
  });
});
