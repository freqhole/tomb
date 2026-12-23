import { z } from "zod";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { isAvatarHash } from "./value.js";

export const PROFILE_AVATAR_FEATURE = "profile-avatar";
export const PROFILE_AVATAR_VERSION = 1;

const hash = z.string().refine(isAvatarHash);
const request = z.strictObject({
  type: z.literal("haruspex:avatar-request"), v: z.literal(1), hash,
});
const response = z.strictObject({
  type: z.literal("haruspex:avatar"), v: z.literal(1), hash, data: z.string().nullable(),
});
export type AvatarMessage = z.output<typeof request> | z.output<typeof response>;

export const AVATAR_MESSAGE_KINDS: readonly KindEntry<AvatarMessage>[] = reserveHaruspexKinds([
  {
    ty: "haruspex:avatar-request", request: true, max_v: 1,
    decode: (value) => request.parse(value), encode: (value) => request.parse(value),
  },
  {
    ty: "haruspex:avatar", request: false, max_v: 1,
    decode: (value) => response.parse(value), encode: (value) => response.parse(value),
  },
]);
