import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validateAvatar } from "../social/profile/profile.js";

export function isAvatarHash(value: unknown): value is string {
  return typeof value === "string" && /^blake3:[0-9a-fA-F]{64}$/u.test(value);
}

export function avatarHash(data: string): string {
  return `blake3:${bytesToHex(blake3(new TextEncoder().encode(data)))}`;
}

export const isAvatarData = (data: string): boolean => data.startsWith("data:") && validateAvatar(data).ok;
export const validAvatarData = (hash: string, data: string): boolean =>
  isAvatarHash(hash) && isAvatarData(data) && avatarHash(data) === hash.toLowerCase();
