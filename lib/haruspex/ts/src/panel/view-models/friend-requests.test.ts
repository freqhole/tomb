import { expect, it } from "vitest";
import type { AppEntry } from "../../inbox/model.js";
import { sharedApps } from "./friend-requests.js";

const entry = (app: string, name: string, icon?: string): AppEntry =>
  ({ app, name, ...(icon ? { icon } : {}), kinds: [], version: 1 });
const mine = [
  entry("notes", "notes"), entry("canvas", "canvas", "data:image/png;base64,AAAA"), entry("music", "music"),
  entry("chess", "chess"), entry("maps", "maps"), entry("only-mine", "only mine"),
];
it("shows at most three shared apps from your registry plus a count, labeled unverified", () => {
  expect(sharedApps(["music", "canvas", "notes", "chess", "maps", "theirs-only"], mine)).toEqual({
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
  expect(sharedApps([...Array.from({ length: 8 }, (_, index) => `other-${index}`), "music"], mine)).toBeUndefined();
  expect(sharedApps(["music"], mine)).toEqual({ apps: [{ app: "music", name: "music" }], moreCount: 0, claim: "unverified" });
});

it("returns nothing without a claim or without overlap", () => {
  expect(sharedApps(undefined, mine)).toBeUndefined();
  expect(sharedApps(["theirs-only"], mine)).toBeUndefined();
});

it("never matches a private local app against an unverified request claim", () => {
  expect(sharedApps(["hidden"], [{ ...entry("hidden", "hidden"), visibility: "invite_only" }])).toBeUndefined();
});
