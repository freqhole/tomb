import { expect, it, vi } from "vitest";
import { privacySettingsView } from "./settings.js";

it("shows which answers sync and which the app locked, and writes a change through update", () => {
  const update = vi.fn();
  const view = privacySettingsView({
    presence: "friends", requests: "allowed", reachability: "nobody", relay_use: {},
    locks: { reachability: { value: "nobody", reason: "a kiosk" } },
  }, update);
  expect(view).toMatchObject({
    presence: { value: "friends", synced: true },
    requests: { value: "allowed", synced: true },
    reachability: { value: "nobody", synced: false, lockedReason: "a kiosk" },
  });
  expect(view.presence).not.toHaveProperty("lockedReason");
  view.requests.onChange("not_allowed");
  expect(update).toHaveBeenCalledWith({ requests: "not_allowed" });
});
