import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  validateAvatar,
  validateBio,
  validateDisplayName,
  validateHandle,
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
    new URL("../../../rust/fixtures/profile/validators.json", import.meta.url),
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
});
