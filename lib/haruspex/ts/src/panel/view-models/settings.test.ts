import { expect, it } from "vitest";
import { privacySettingsView } from "./settings.js";

it("shows which answers sync and which the app locked", () => {
  const view = privacySettingsView({
    presence: "friends", requests: "allowed", reachability: "nobody",
    locks: { reachability: { value: "nobody", reason: "a kiosk" } },
  });
  expect(view).toEqual({
    presence: { value: "friends", synced: true },
    requests: { value: "allowed", synced: true },
    reachability: { value: "nobody", synced: false, lockedBecause: "a kiosk" },
  });
});
