import { z } from "zod";
import { negotiate, type FeatureMap } from "../protocol/features.js";
import type { CoreMessage, KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { isAvatarHash } from "./value.js";

const PROFILE_AVATAR_FEATURE = "profile-avatar";
export const AVATAR_FEATURES = { [PROFILE_AVATAR_FEATURE]: 1 };
export const agreesOnAvatar = (remote: FeatureMap | undefined) =>
  negotiate(AVATAR_FEATURES, remote).supports(PROFILE_AVATAR_FEATURE) !== undefined;
export type AvatarHello = Extract<CoreMessage, { type: "hello" | "hello-ok" }>;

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

export const isAvatarKind = (type: unknown): type is AvatarMessage["type"] =>
  AVATAR_MESSAGE_KINDS.some(({ ty }) => type === ty);
