import { z } from "zod";

import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { DeviceOpWireSchema, MAX_DEVICE_OPS, peerKeyText } from "./wire.js";

export const DEVICE_OPS_FEATURE = "device-ops";
export const DEVICE_OPS_VERSION = 1;
const DEVICE_OPS_TYPE = "haruspex:device-ops";
const schema = z.object({
  type: z.literal(DEVICE_OPS_TYPE),
  v: z.literal(DEVICE_OPS_VERSION).default(DEVICE_OPS_VERSION),
  identity: peerKeyText,
  ops: z.array(DeviceOpWireSchema).max(MAX_DEVICE_OPS).readonly(),
});
export type DeviceOpsMessage = z.infer<typeof schema>;
export const DEVICE_OPS_KINDS: readonly KindEntry<DeviceOpsMessage>[] = reserveHaruspexKinds([{
  ty: DEVICE_OPS_TYPE, request: false, max_v: DEVICE_OPS_VERSION,
  decode: (value) => schema.parse(value), encode: (message) => schema.parse(message),
}]);
