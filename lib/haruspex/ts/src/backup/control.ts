// the backup control record (contracts 4.4): the write key seed, the last accepted `seq`, and
// where each slot's bundle lives. it is the `backup-control` dataset inside the bundle, kept in
// its json shape, so any device holding the dataset key can update the backup without a passkey
// ceremony.

import { base64url, fromBase64url } from "../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../identity/foundation/index.js";
import { ed25519Signer } from "../identity/ed25519.js";
import type { Signature } from "../identity/signing.js";
import { putProofBytes, retractProofBytes } from "../relay/id.js";
import { isUint, parseUuid, type BackupRng } from "./bundle.js";

export const CONTROL_DATASET = "backup-control";

/** the client's own floor between backups (plan 3.4): one hour. */
const DEFAULT_INTERVAL_FLOOR_MS = 60 * 60 * 1000;

export interface BackupTarget {
  slot_id: string;
  credential_id?: string;
  kind: "passkey" | "recovery_code";
  /** `locator:<hex>`, from `locator(unlock)`. */
  locator: string;
  hubs: PeerKey[];
  /** assumption (CHAT): opaque json owned by the relay card (BACKUP-1a3), as in rust. */
  hub_slot_state?: unknown;
}

export interface ControlRecord {
  v: 1;
  /** base64url of the 32-byte seed of the ed25519 write key `W`. */
  write_seed: string;
  last_seq: number;
  targets: BackupTarget[];
  enabled: boolean;
  interval_floor_ms: number;
  last_ok_at?: number;
}

/** a new, enabled record with a fresh write seed (one draw) and no targets yet. */
export const newControlRecord = (rng: BackupRng): ControlRecord => ({
  v: 1, write_seed: base64url(rng.draw(32)), last_seq: 0, targets: [], enabled: true,
  interval_floor_ms: DEFAULT_INTERVAL_FLOOR_MS,
});

/** `write_pub`, the public half of `W`, as an `ed25519-v1` peer key. */
export const writePub = (record: ControlRecord): PeerKey => ed25519Signer(fromBase64url(record.write_seed)!).key;

/** a write-key proof as the relay wire carries it. */
export interface BackupRelayProof {
  write_pub?: string;
  seq: number;
  sig: Signature;
}

/**
 * `W`'s proof for a put to `relay` (contracts 4.6); `bind` names `write_pub`, for the first put
 * to a slot. `headerAad` is `relayHeaderAad` of the put.
 */
export async function putProof(
  record: ControlRecord, relay: PeerKey, headerAad: Uint8Array, payload: Uint8Array, seq: number, bind: boolean,
): Promise<BackupRelayProof> {
  const signer = ed25519Signer(fromBase64url(record.write_seed)!);
  const write_pub = bind ? signer.key : undefined;
  const sig = await signer.sign(putProofBytes({ relay, headerAad, payload, seq, writePub: write_pub }));
  return { ...(write_pub !== undefined && { write_pub }), seq, sig };
}

/** `W`'s proof retracting its slot at `locator` (`locator:<hex>`) on `relay`. */
export async function retractProof(
  record: ControlRecord, relay: PeerKey, locator: string, seq: number,
): Promise<BackupRelayProof> {
  const sig = await ed25519Signer(fromBase64url(record.write_seed)!).sign(retractProofBytes({ relay, locator, seq }));
  return { seq, sig };
}

/**
 * the merge rule of contracts 4.5: the higher `last_seq` wins (ties keep `a`), and the targets
 * are the union by `slot_id`, the winner's entry first.
 */
export function mergeControl(a: ControlRecord, b: ControlRecord): ControlRecord {
  const [winner, loser] = b.last_seq > a.last_seq ? [b, a] : [a, b];
  const kept = new Set(winner.targets.map(target => target.slot_id));
  return { ...winner, targets: [...winner.targets, ...loser.targets.filter(target => !kept.has(target.slot_id))] };
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value: Fields, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || value === null || check(value);

function validTarget(value: unknown): boolean {
  if (!isFields(value) || !only(value, ["slot_id", "credential_id", "kind", "locator", "hubs", "hub_slot_state"])) return false;
  const { slot_id, credential_id, kind, locator, hubs } = value;
  return parseUuid(slot_id) !== undefined && optional(credential_id, id => typeof id === "string") &&
    (kind === "passkey" || kind === "recovery_code") && typeof locator === "string" &&
    Array.isArray(hubs) && hubs.every(hub => {
      if (typeof hub !== "string") return false;
      const parsed = parsePeerKey(hub);
      return parsed.ok && parsed.peer_key === hub;
    });
}

/** the shape rust's `ControlRecord` deserializes (unknown fields refused) with `v == 1`. */
export function validControl(value: unknown): boolean {
  const keys = ["v", "write_seed", "last_seq", "targets", "enabled", "interval_floor_ms", "last_ok_at"];
  if (!isFields(value) || !only(value, keys)) return false;
  const { v, write_seed, last_seq, targets, enabled, interval_floor_ms, last_ok_at } = value;
  return v === 1 && typeof write_seed === "string" && fromBase64url(write_seed)?.length === 32 &&
    isUint(last_seq) && Array.isArray(targets) && targets.every(validTarget) && typeof enabled === "boolean" &&
    isUint(interval_floor_ms) && optional(last_ok_at, isUint);
}
