import { z } from "zod";

import { peerKeyCanonical } from "../identity/foundation/schema.js";
import type { PeerKey } from "../identity/foundation/types.js";
import { MAX_SIGNATURE_SUITE_BYTES, MAX_SIGNATURE_VALUE_BYTES } from "../identity/verify-signature.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { DEVICE_ICONS } from "./appearance.js";
import type { DeviceOp, DeviceOpStatement } from "./ops.js";
import { hasPrivateDeviceAppearance } from "./statement.js";

export const MAX_FRIEND_AUTHORITY = 32;
export const MAX_DEVICE_OPS = 64;
export const MAX_DEVICE_OP_DEPS = 512;
export const peerKeyText = z.custom<PeerKey>((value) =>
  typeof value === "string" && value.length <= 256 && peerKeyCanonical.safeParse(value).success);

const encoder = new TextEncoder();
export const SignatureWireSchema = z.strictObject({
  suite: z.string().refine((text) => {
    const bytes = encoder.encode(text).length;
    return bytes >= 1 && bytes <= MAX_SIGNATURE_SUITE_BYTES;
  }),
  value: z.string().refine((text) => encoder.encode(text).length <= MAX_SIGNATURE_VALUE_BYTES),
});
export const FriendSignatureWireSchema = z.object({ ...SignatureWireSchema.shape, by: peerKeyText.optional() });
export type FriendSignature = z.infer<typeof FriendSignatureWireSchema>;

export const DeviceOpDepIds = z.array(z.string().min(1).max(128)).max(MAX_DEVICE_OP_DEPS);
const boundedText = (max: number) => z.string().min(1).refine(text => [...text].length <= max);
/**
 * the app a device runs, as the device itself states it: a web peer gives its app name and page
 * host (`{ name: "haruspex", host: "example.com:5173" }`), a rust or tauri app its app id
 * (`{ name: "net.freqhole.necropolis" }`). same shape as rust's appearance `app`.
 */
export const deviceAppFields = z.strictObject({ name: boundedText(64), host: boundedText(256).optional() });
export const deviceAppearanceFields = z.strictObject({
  label: boundedText(64).optional(),
  icon: z.enum(DEVICE_ICONS).optional(),
  app: deviceAppFields.optional(),
});
export type DeviceAppearance = z.infer<typeof deviceAppearanceFields>;
export type DeviceApp = z.infer<typeof deviceAppFields>;
// unknown kinds and fields decode and stay in the signed bytes; replay judges them.
export const DeviceOpStatementWireSchema = z.looseObject({
  identity: peerKeyText,
  kind: z.string(),
  key: peerKeyText,
  by: peerKeyText,
  deps: DeviceOpDepIds.readonly(),
  at: UnixMillisSchema,
  // replay judges the value; the wire only bounds it.
  rules: z.number().int().min(0).max(65535).optional(),
}).refine(statement => !hasPrivateDeviceAppearance(statement)) satisfies z.ZodType<DeviceOpStatement, unknown>;
export const DeviceOpWireSchema = z.object({
  id: z.string().min(1).max(128),
  statement: DeviceOpStatementWireSchema,
  signature: SignatureWireSchema,
  accepted: SignatureWireSchema.optional(),
}) satisfies z.ZodType<DeviceOp, unknown>;
export const FriendAuthorityWireSchema = z.array(DeviceOpWireSchema).max(MAX_FRIEND_AUTHORITY).readonly();

export const DEVICE_OPS_TYPE = "haruspex:device-ops";
export const DEVICE_OPS_VERSION = 1;
export const DeviceOpsMessageSchema = z.object({
  type: z.literal(DEVICE_OPS_TYPE),
  v: z.literal(DEVICE_OPS_VERSION).default(DEVICE_OPS_VERSION),
  identity: peerKeyText,
  ops: z.array(DeviceOpWireSchema).max(MAX_DEVICE_OPS).readonly(),
});
