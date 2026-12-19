import { describe, expect, it } from "vitest";
import { adminErrorMessage } from "./dispatch.js";

describe("adminErrorMessage", () => {
  it("prefers the first structured detail", () => {
    expect(
      adminErrorMessage({
        message: "request failed",
        response: { errors: [{ detail: "specific failure" }, { detail: "another failure" }] },
      }),
    ).toBe("specific failure");
  });

  it("falls back to the thrown error message when no structured detail exists", () => {
    expect(adminErrorMessage(new Error("request failed"))).toBe("request failed");
    expect(adminErrorMessage({ response: { errors: [] } })).toBe("[object Object]");
  });
});
