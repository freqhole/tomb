// the write key `W` of a backup copy (contract 4.6), the ts twin of rust's `backup/write_key.rs`:
// an ed25519 key from a 32-byte seed that signs the relay proofs for putting and retracting the
// copy's slot.

import type { PeerKey } from "../identity/foundation/index.js";
import { ed25519Signer } from "../identity/ed25519.js";
import type { Signature } from "../identity/signing.js";
import { putProofBytes, retractProofBytes } from "../relay/id.js";

/** a write-key proof as the relay wire carries it. */
export interface BackupRelayProof {
  write_pub?: string;
  seq: number;
  sig: Signature;
}

/**
 * `W`'s proof for a put to `relay`; `bind` names `write_pub`, for the first put to a slot.
 * `headerAad` is `relayHeaderAad` of the put.
 */
export async function putProof(
  writeSeed: Uint8Array, relay: PeerKey, headerAad: Uint8Array, payload: Uint8Array, seq: number, bind: boolean,
): Promise<BackupRelayProof> {
  const signer = ed25519Signer(writeSeed);
  const write_pub = bind ? signer.key : undefined;
  const sig = await signer.sign(putProofBytes({ relay, headerAad, payload, seq, writePub: write_pub }));
  return { ...(write_pub !== undefined && { write_pub }), seq, sig };
}

/** `W`'s proof retracting its slot at `locator` (`locator:<hex>`) on `relay`. */
export async function retractProof(
  writeSeed: Uint8Array, relay: PeerKey, locator: string, seq: number,
): Promise<BackupRelayProof> {
  const sig = await ed25519Signer(writeSeed).sign(retractProofBytes({ relay, locator, seq }));
  return { seq, sig };
}
