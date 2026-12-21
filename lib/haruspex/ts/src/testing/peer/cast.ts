// shared fictional peers and deterministic ids for tests, scenarios, and stories.

import { sha256 } from "@noble/hashes/sha256.js";

import { ed25519Signer } from "../../identity/ed25519.js";
import type { PeerKey } from "../../identity/index.js";
import type { Signer } from "../../identity/signing.js";
import type { IdSource } from "../../peer/ports.js";
import type { CastMember, CastName } from "./types.js";

const signers = new Map<CastName, Signer>();

/** signs as a cast member. the seed is public (sha256 of "haruspex-cast:<name>"), so these keys are for tests and stories only. */
export function castSigner(name: CastName): Signer {
  let signer = signers.get(name);
  if (signer === undefined) {
    signer = ed25519Signer(sha256(`haruspex-cast:${name}`));
    signers.set(name, signer);
  }
  return signer;
}

function member(name: CastName, displayName: string, bio: string): CastMember {
  return { name, key: castSigner(name).key, card: { displayName, bio } };
}

export const cast: Readonly<Record<CastName, CastMember>> = {
  nancy: member("nancy", "nancy", "always has a plan and a spare snack to share."),
  sluggo: member("sluggo", "sluggo", "likes a slow morning and a fast game of tag."),
  fritzi: member("fritzi", "fritzi", "knows how to make everyone feel at home."),
  rollo: member("rollo", "rollo", "loves sharing his latest finds with friends."),
  butch: member("butch", "butch", "can turn any afternoon into a pickup game."),
  irma: member("irma", "irma", "brings good stories and remembers the little things."),
  oona: member("oona", "oona goosepimple", "finds a little wonder in every ordinary day."),
  phil: member("phil", "phil fumble", "never lets a small mishap spoil a good laugh."),
};

const byKey = new Map(Object.values(cast).map((member) => [member.key, member]));

export function castByKey(key: PeerKey): CastMember | undefined {
  return byKey.get(key);
}

export function castKey(name: CastName): PeerKey {
  return cast[name].key;
}

export function createSeqIds(seed: string): IdSource {
  let sequence = 0n;
  return {
    next: (purpose) => JSON.stringify([seed, purpose, (sequence++).toString()]),
  };
}
