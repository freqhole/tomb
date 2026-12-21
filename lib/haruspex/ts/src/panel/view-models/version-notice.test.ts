import { describe, expect, it } from "vitest";

import { versionNotice } from "./version-notice.js";

describe("versionNotice", () => {
  it("shows no notice for a peer that is fine or unknown", () => {
    expect(versionNotice({ kind: "ok" })).toEqual({ kind: "ok" });
    expect(versionNotice({ kind: "unknown", action: "allow" })).toEqual({ kind: "ok" });
    expect(versionNotice({ kind: "unknown", action: "deny" })).toEqual({ kind: "ok" });
  });

  it("carries only the data the ui needs to choose its words", () => {
    expect(versionNotice({ kind: "deprecated", reason: "old line", until: 1800000000000 }))
      .toStrictEqual({ kind: "deprecated", until: 1800000000000 });
    expect(versionNotice({ kind: "deprecated" })).toStrictEqual({ kind: "deprecated" });
    expect(versionNotice({ kind: "update-required", min: "1.2.0", reason: "needs 1.2.0" }))
      .toStrictEqual({ kind: "update-required", min: "1.2.0" });
  });
});
