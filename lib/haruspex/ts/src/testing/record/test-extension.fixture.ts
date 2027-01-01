import type { ExtSpec } from "../../record/ext_registry.js";

export const TEST_EXTENSION: ExtSpec = {
  namespace: "test-extension",
  owner: "test-owner",
  version: 1,
  carriageKinds: ["test.record", "social.pending_request", "social.profile_card"],
  maxBytes: 32,
  validateV1(value: unknown): boolean {
    return typeof value === "object" && value !== null &&
      "label" in value && typeof value.label === "string";
  },
};
