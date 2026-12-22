import { blake3 } from "@noble/hashes/blake3.js";

import type { PeerKey } from "../../identity/index.js";
import { canonicalJson } from "../../record/canonical.js";
import { LINK_WORDS } from "./words.js";

/** the few words both screens show; equal words mean both sides saw the same nonce and keys. */
export function linkCode(nonce: string, existing: PeerKey, key: PeerKey): readonly string[] {
  const hash = blake3(canonicalJson({ domain: "haruspex/link-code/v1", nonce, existing, key }));
  return Array.from(hash.subarray(0, 3), (byte) => LINK_WORDS[byte]!);
}
