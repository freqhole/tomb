import { expect, it } from "vitest";
import { defaultSocialPolicy } from "../../../social/policy/defaults.js";
import { lockedValue, policyAnswer, projectPolicy } from "./rules.js";

it("maps the request answer onto the policy's request mode and back", () => {
  const policy = defaultSocialPolicy();
  const closed = projectPolicy(policy, "not_allowed");
  expect(closed.requestMode).toBe("nobody");
  expect(policyAnswer(closed)).toBe("not_allowed");
  expect(projectPolicy(closed, "not_allowed")).toBe(closed);
  expect(policyAnswer(projectPolicy(closed, "allowed"))).toBe("allowed");
});

it("lets an app lock win over the person's choice", () => {
  expect(lockedValue("reachability", "open", { reachability: { value: "nobody", reason: "a kiosk" } })).toBe("nobody");
  expect(lockedValue("presence", "everyone", {})).toBe("everyone");
});
