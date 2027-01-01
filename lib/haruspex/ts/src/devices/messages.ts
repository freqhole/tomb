import type { z } from "zod";

import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { DEVICE_OPS_TYPE, DEVICE_OPS_VERSION, DeviceOpsMessageSchema as schema } from "./schema.js";

export { DEVICE_OPS_VERSION } from "./schema.js";
export const DEVICE_OPS_FEATURE = "device-ops";
export type DeviceOpsMessage = z.infer<typeof schema>;
export const DEVICE_OPS_KINDS: readonly KindEntry<DeviceOpsMessage>[] = reserveHaruspexKinds([{
  ty: DEVICE_OPS_TYPE, request: false, max_v: DEVICE_OPS_VERSION,
  decode: (value) => schema.parse(value), encode: (message) => schema.parse(message),
}]);
