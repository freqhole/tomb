import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validateAvatar } from "../social/profile/profile.js";

export function isAvatarHash(value: unknown): value is string {
  return typeof value === "string" && /^blake3:[0-9a-f]{64}$/i.test(value);
}

export function avatarHash(data: string): string {
  return `blake3:${bytesToHex(blake3(new TextEncoder().encode(data)))}`;
}

export function validAvatarData(hash: string, data: string): boolean {
  return isAvatarHash(hash) && data.startsWith("data:") && validateAvatar(data).ok &&
    avatarHash(data) === hash.toLowerCase();
}
