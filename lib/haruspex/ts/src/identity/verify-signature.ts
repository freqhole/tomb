// signature verification by suite: a small table, so a new algorithm is one more entry. anything
// it does not understand (suite, key, value or size) is false, never a throw.

import type { PeerKey } from "./foundation/index.js";
import { verifyEd25519V1 } from "./ed25519.js";
import type { Signature, VerifySignature } from "./signing.js";

export const MAX_SIGNATURE_SUITE_BYTES = 32;
export const MAX_SIGNATURE_VALUE_BYTES = 16 * 1024;

const suites: Readonly<Record<string, (key: PeerKey, message: Uint8Array, value: string) => boolean>> = {
  "ed25519-v1": verifyEd25519V1,
};

const encoder = new TextEncoder();

/** a value shaped like a signature within the wire bounds; says nothing about validity. */
export function isSignature(value: unknown): value is Signature {
  if (typeof value !== "object" || value === null) return false;
  const { suite, value: text } = value as Record<string, unknown>;
  if (typeof suite !== "string" || typeof text !== "string") return false;
  const suiteBytes = encoder.encode(suite).length;
  return suiteBytes >= 1 && suiteBytes <= MAX_SIGNATURE_SUITE_BYTES &&
    encoder.encode(text).length <= MAX_SIGNATURE_VALUE_BYTES;
}

export const verifySignature: VerifySignature = (key, message, signature) => {
  if (!isSignature(signature) || !Object.hasOwn(suites, signature.suite)) return false;
  try {
    return suites[signature.suite](key, message, signature.value);
  } catch {
    return false;
  }
};
