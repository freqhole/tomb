// signing ports: what a host provides to sign as an identity, and the shape of a signature.
// types only. the suite name is part of every signature so algorithms can change later:
// a verifier dispatches on the suite and fails closed on one it does not know.

import type { PeerKey } from "./foundation/index.js";

/** `ed25519-v1` is the only suite implemented; a received signature may name any suite (at most 32 bytes), and a verifier returns false for one it does not know. */
export type SignatureSuite = "ed25519-v1" | (string & {});

export interface Signature {
  readonly suite: SignatureSuite;
  /** base64url without padding; bounded at 16 KiB so post-quantum signatures fit. */
  readonly value: string;
}

/** signs as one identity; the private key stays in the host (a store, a keychain, midden). */
export interface Signer {
  readonly key: PeerKey;
  sign(message: Uint8Array): Signature | Promise<Signature>;
}

/** true only for a valid signature by `key` over `message`; an unknown suite or a bad key is false, never a throw. */
export type VerifySignature = (
  key: PeerKey,
  message: Uint8Array,
  signature: Signature,
) => boolean | Promise<boolean>;
