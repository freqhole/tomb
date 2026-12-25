import { expect, it } from "vitest";
import type { AppEntry } from "../../inbox/model.js";
import type { Introduction } from "../../social/core/decision.js";
import { sharedApps } from "./friend-requests.js";

const entry = (app: string, name: string, icon?: string): AppEntry =>
  ({ app, name, ...(icon ? { icon } : {}), kinds: [], version: 1 });
const mine = [
  entry("notes", "notes"), entry("canvas", "canvas", "data:image/png;base64,AAAA"), entry("music", "music"),
  entry("chess", "chess"), entry("maps", "maps"), entry("only-mine", "only mine"),
];
// the wire does not carry a claim yet: an in-memory introduction stands in for one that does.
const introduction = (apps: string[]): Introduction & { apps: string[] } => ({
  name: "sluggo", bio: null, avatar: null, accent: null, message: null, via: null, vouchedBy: null, apps,
});

it("shows at most three shared apps from your registry plus a count, labeled unverified", () => {
  const claim = introduction(["music", "canvas", "notes", "chess", "maps", "theirs-only"]);
  expect(sharedApps(claim.apps, mine)).toEqual({
    apps: [
      { app: "canvas", name: "canvas", icon: "data:image/png;base64,AAAA" },
      { app: "chess", name: "chess" },
      { app: "maps", name: "maps" },
    ],
    moreCount: 2,
    claim: "unverified",
  });
});

it("never takes a name or icon from the claim and reads no more than eight claimed ids", () => {
  const claim = introduction([...Array.from({ length: 8 }, (_, index) => `other-${index}`), "music"]);
  expect(sharedApps(claim.apps, mine)).toBeUndefined();
  expect(sharedApps(["music"], mine)).toEqual({ apps: [{ app: "music", name: "music" }], moreCount: 0, claim: "unverified" });
});

it("returns nothing without a claim or without overlap", () => {
  expect(sharedApps(undefined, mine)).toBeUndefined();
  expect(sharedApps(introduction(["theirs-only"]).apps, mine)).toBeUndefined();
});
