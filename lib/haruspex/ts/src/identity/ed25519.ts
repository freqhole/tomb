// the ed25519-v1 suite: a signer from a 32-byte seed and the strict check behind the suite table.

import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import { parsePeerKey, type PeerKey } from "./foundation/index.js";
import type { Signer } from "./signing.js";

const ALPHABET = /^[A-Za-z0-9_-]*$/;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** strict: the url-safe alphabet, no padding, and only the one text that encodes these bytes. */
function fromBase64url(text: string): Uint8Array | undefined {
  if (!ALPHABET.test(text) || text.length % 4 === 1) return undefined;
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return base64url(bytes) === text ? bytes : undefined;
}

/** signs as the ed25519-v1 key whose seed this is; for tests and hosts that hold a seed. */
export function ed25519Signer(seed: Uint8Array): Signer {
  if (seed.length !== 32) throw new Error("an ed25519 seed is 32 bytes");
  const secret = Uint8Array.from(seed);
  const key = parsePeerKey(`ed25519-v1:${bytesToHex(ed25519.getPublicKey(secret))}`);
  if (!key.ok) throw new Error(`invalid ed25519 public key: ${key.error}`);
  return {
    key: key.peer_key,
    sign: (message) => ({ suite: "ed25519-v1", value: base64url(ed25519.sign(message, secret)) }),
  };
}

export function verifyEd25519V1(key: PeerKey, message: Uint8Array, value: string): boolean {
  const match = /^ed25519-v1:([0-9a-f]{64})$/.exec(key);
  const signature = fromBase64url(value);
  if (match === null || signature?.length !== 64) return false;
  try {
    return ed25519.verify(signature, message, hexToBytes(match[1]), { zip215: false });
  } catch {
    return false;
  }
}
