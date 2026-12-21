// shared fictional peers and deterministic ids for tests, scenarios, and stories.

import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import type { IdSource } from "../../peer/ports.js";
import type { CastMember, CastName } from "./types.js";

function member(name: CastName, displayName: string, bio: string): CastMember {
  // these deterministic identifiers are not signing keys; never use them to verify signatures.
  const key = parsePeerKey(`ed25519-v1:${bytesToHex(sha256(`haruspex-cast:${name}`))}`);
  if (!key.ok) throw new Error(`invalid cast key for ${name}: ${key.error}`);
  return { name, key: key.peer_key, card: { displayName, bio } };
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
