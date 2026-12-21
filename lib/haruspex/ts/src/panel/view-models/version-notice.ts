import type { Verdict } from "../../version/policy.js";

/**
 * what a peer's release version means for the user (flow F15). the data carries no words: the ui
 * chooses them. a peer that is fine, or whose release is unknown, shows no notice.
 */
export type VersionNoticeViewModel =
  | { kind: "ok" }
  | {
    kind: "deprecated";
    /** when the policy owner expects to require an update, as a unix time in milliseconds. */
    until?: number; // needs: peer.versionPolicy
  }
  | {
    kind: "update-required";
    /** the lowest release that works with this one. */
    min: string; // needs: peer.versionPolicy
  };

export function versionNotice(verdict: Verdict): VersionNoticeViewModel {
  switch (verdict.kind) {
    case "deprecated":
      return verdict.until === undefined ? { kind: "deprecated" } : { kind: "deprecated", until: verdict.until };
    case "update-required":
      return { kind: "update-required", min: verdict.min };
    case "ok":
    case "unknown":
      return { kind: "ok" };
  }
}
