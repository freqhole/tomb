import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import type { RelayKind } from "./ports.js";

/** hex(blake3(kind, 0x00, payload)): the same signed statement always gets the same id. */
export function relayItemId(kind: RelayKind, payload: Uint8Array): string {
  const kindBytes = utf8ToBytes(kind);
  const input = new Uint8Array(kindBytes.length + 1 + payload.length);
  input.set(kindBytes);
  input.set(payload, kindBytes.length + 1);
  return bytesToHex(blake3(input));
}
