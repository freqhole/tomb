import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { parsePeerKey } from "../identity/index.js";
import { canonicalJson } from "../record/index.js";
import type { RelayKind, RelayLocator, RelayTarget } from "./ports.js";

/** reads a target text, as rust's `RelayTarget::from_str`; anything else is undefined (`invalid`). */
export function parseRelayTarget(text: string): RelayTarget | undefined {
  if (text.startsWith("locator:")) return /^locator:[0-9a-f]{64}$/.test(text) ? text as RelayLocator : undefined;
  const key = parsePeerKey(text);
  return key.ok ? key.peer_key : undefined;
}

/**
 * the header bytes a seal authenticates, as rust's `relay_header_aad`. ttl_ms and app stay out (a
 * relay may clamp or ignore them); slot is in, so a relay cannot move an item to another slot.
 */
export const relayHeaderAad = ({ suite, kind, target, slot }: {
  readonly suite: string; readonly kind: RelayKind; readonly target: string; readonly slot?: string;
}): Uint8Array =>
  canonicalJson({ domain: "haruspex/relay-header/v1", v: 2, suite, kind, target, ...(slot !== undefined && { slot }) });

/**
 * the bytes a write key signs for a put to `relay` (its peer key text), as rust's
 * `put_proof_bytes`; `writePub` is present only on a put that binds the slot.
 */
export const putProofBytes = ({ relay, headerAad, payload, seq, writePub }: {
  readonly relay: string; readonly headerAad: Uint8Array; readonly payload: Uint8Array; readonly seq: number;
  readonly writePub?: string;
}): Uint8Array => canonicalJson({
  domain: "haruspex/backup-put/v1",
  relay,
  header: bytesToHex(sha256(headerAad)),
  payload: bytesToHex(sha256(payload)),
  seq,
  ...(writePub !== undefined && { write_pub: writePub }),
});

/** the bytes a write key signs to retract its slot at `locator` (`locator:<hex>`) on `relay`. */
export const retractProofBytes = ({ relay, locator, seq }: {
  readonly relay: string; readonly locator: string; readonly seq: number;
}): Uint8Array => canonicalJson({ domain: "haruspex/backup-retract/v1", relay, locator, seq });

/** the bytes a device key signs so `relay` drops and refuses what it holds for that device. */
export const forgetProofBytes = ({ relay, device, app }: { readonly relay: string; readonly device: string; readonly app?: string }): Uint8Array =>
  canonicalJson(app === undefined
    ? { domain: "haruspex/relay-forget/v1", relay, device }
    : { domain: "haruspex/relay-forget/v1", relay, device, app });

/** hex(blake3(kind, 0x00, payload)): the same signed statement always gets the same id. */
export function relayItemId(kind: RelayKind, payload: Uint8Array): string {
  const kindBytes = utf8ToBytes(kind);
  const input = new Uint8Array(kindBytes.length + 1 + payload.length);
  input.set(kindBytes);
  input.set(payload, kindBytes.length + 1);
  return bytesToHex(blake3(input));
}
