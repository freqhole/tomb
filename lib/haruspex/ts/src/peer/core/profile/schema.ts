import { z } from "zod";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { ExtRegistry } from "../../../record/ext_registry.js";
import { BridgeSnapshotSchema } from "../../codegen/schema.js";
import { HOSTED_APPS_NAMESPACE } from "./rules.js";

const carriage = "profile-response";
// the bridge and profile extension carry the same Rust FriendHostedApp.
const appsSchema = BridgeSnapshotSchema.shape.friendHostedApps.unwrap().unwrap().valueType;
const hostedAppsSchema = z.object({ v: z.literal(1), apps: appsSchema });
const registry = new ExtRegistry();
registry.register({
  namespace: HOSTED_APPS_NAMESPACE, owner: "haruspex", version: 1,
  carriageKinds: [carriage], maxBytes: DEFAULT_RECORD_LIMITS.maxBytes,
  validateV1: value => hostedAppsSchema.safeParse(value).success,
});

export function readHostedApps(value: unknown) {
  if (value === undefined) return [];
  try {
    registry.validate(carriage, { [HOSTED_APPS_NAMESPACE]: value }, DEFAULT_RECORD_LIMITS);
  } catch {
    return [];
  }
  const parsed = hostedAppsSchema.safeParse(value);
  return parsed.success ? parsed.data.apps : [];
}
