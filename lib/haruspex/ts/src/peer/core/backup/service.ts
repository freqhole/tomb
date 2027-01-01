// the backup facade over the peer's store and its relays: one recovery-code slot at one hub,
// kept fresh within the control record's floor interval. the bundle and its slots come from
// `backup/`; the hub holds it as `haruspex:backup` at the code's locator. the twin of rust's
// `peer/core/backup.rs`.

import { blake3 } from "@noble/hashes/blake3.js";
import {
  addSlot, BackupError, build, CONTROL_DATASET, DatasetRegistry, DEFAULT_SIZE_POLICY, generateRecoveryCode,
  importBundle, locator, newControlRecord, osBackupRng, parseRecoveryCode, putProof, recoveryCodeText, retractProof,
  type BackupTarget, type ControlRecord, type Datasets, type KeySlot, type Unlock,
} from "../../../backup/index.js";
import { uuidFrom } from "../../../backup/bundle.js";
import { armBackupKey, parseRecoveryString, recoveryString, type BackupMaintenance } from "../../../backup/recovery.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { hexEncode } from "../../../identity/foundation/hex.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { canonicalJson } from "../../../record/canonical.js";
import type { RecordLimits } from "../../../record/extra.js";
import { relayHeaderAad } from "../../../relay/id.js";
import { RELAY_LOCATOR_KIND, type RelayMessage } from "../../../relay/messages.js";
import { RecordIdSchema, UnixMillisSchema } from "../../../social/core/primitives.js";
import type { JsonValue } from "../../../social/policy/types.js";
import type { Cancel } from "../../ports.js";
import {
  backupFailure, type BackupCopies, type BackupCopy, type BackupCopyChanged, type BackupCopyFound, type BackupCopyState,
  type BackupEnabled, type BackupFile, type BackupImported, type BackupReason, type BackupResult,
  type BackupRestored, type BackupState, type BackupStatus, type BackupUsage, type PeerBackup, type RecoveryCodeState,
} from "../../backup.js";
import type { CoreContext } from "../context.js";
import { queueRecovery, queueRemoval } from "../devices/removal.js";
import { readOwnProfile } from "../profile/index.js";
import { openSession } from "../relay/session.js";
import { exportBackupFile, Refused } from "./export.js";
import { importChat, openBackup } from "./restore.js";
import { backupMaintenanceValue, type BackupMaintenanceValue } from "../../../sync/schema.js";

const STATE_KIND = "backup_state";
const STATE_ID = RecordIdSchema.parse("local");
/** the state keeps slots and the control record; larger than the default limits. */
const STATE_LIMITS: RecordLimits = { maxBytes: 256 * 1024, maxDepth: 8 };
const SUITE = "key-1";
const SLOT = "bundle";
/** app copies are checked hourly and refreshed weekly while a device is running. */
const COPY_CHECK_MS = 60 * 60 * 1000;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const TTL_MS = 90 * 24 * 60 * 60 * 1000;

interface Stored {
  opted_out: boolean;
  control?: ControlRecord;
  /** assumption (CHAT): the dataset key stays on the device beside `W`, as in rust. */
  key?: string;
  generation: number;
  slots: KeySlot[];
  /** the digest of the datasets the hub last acked. */
  digest?: string;
  armed_at?: number;
  reason?: BackupReason;
  /** the current recovery code's maintenance material; `wrap_key` as base64url. never the code or the seed. */
  maintenance?: StoredMaintenance;
  maintenance_generation?: number;
  maintenance_key?: PeerKey;
  /** the app copy switches (D32 to D37), each with the copies still held at its relay hub. */
  copies?: StoredCopy[];
}

/** `write_seed` signs the app copies at the code's locator; a code made before app copies gets one lazily. */
type StoredMaintenance = Omit<BackupMaintenance, "wrap_key"> & { wrap_key: string; write_seed?: string };

/** a copy at `locator`, signed by `write_seed`; `seq` is the last one used, so a retry or a retract never reuses it. */
interface Placed {
  locator: string;
  write_seed: string;
  seq: number;
  bound: boolean;
  saved_at?: number;
  digest?: string;
}

/** one app's switch as stored: `on` is the person's choice; `placed` are the copies still (or maybe) held, the current code's first. */
interface StoredCopy {
  app: string;
  hub: PeerKey;
  on: boolean;
  placed: Placed[];
  reason?: BackupReason;
}

const fromStored = ({ wrap_key, write_seed: _seed, ...rest }: StoredMaintenance): BackupMaintenance | undefined => {
  const key = fromBase64url(wrap_key);
  return key?.length === 32 ? { ...rest, wrap_key: Uint8Array.from(key) } : undefined;
};

const enabled = (stored: Stored) => stored.control?.enabled ? stored.control : undefined;

function reasonOf(error: unknown): BackupReason {
  if (error instanceof Refused) return error.reason;
  if (!(error instanceof BackupError)) return { code: "failed" };
  const { code } = error.failure;
  return code === "recovery_code_invalid" || code === "bundle_invalid" || code === "bundle_too_large" ? { code } : { code: "failed" };
}

async function load(ctx: CoreContext): Promise<{ stored: Stored; revision: number | null }> {
  const tx = await ctx.store.begin();
  let row;
  try {
    row = await tx.loadOpaque(STATE_KIND, STATE_ID, STATE_LIMITS);
  } finally {
    await tx.rollback();
  }
  const value = row?.deletedAt === null && typeof row.value === "object" && row.value !== null ? row.value as Partial<Stored> : {};
  const stored: Stored = { ...value, opted_out: value.opted_out ?? false, generation: value.generation ?? 0, slots: value.slots ?? [] };
  const shared = await ctx.syncStore.backupMaintenance();
  if (shared) {
    stored.maintenance_generation = shared.generation;
    stored.maintenance_key = shared.backup_key;
    stored.copies = shared.copies;
    if (shared.maintenance === null) delete stored.maintenance;
    else stored.maintenance = shared.maintenance;
  } else if (stored.maintenance !== undefined) {
    stored.maintenance_generation ??= 1;
    stored.maintenance_key ??= stored.maintenance.backup_key.key;
    stored.maintenance.write_seed ??= base64url(osBackupRng.draw(32));
    if (await armedMaintenance(ctx, stored)) await ctx.syncStore.writeBackupMaintenance(syncValue(stored)!);
  }
  return { stored, revision: row?.revision ?? null };
}

function syncValue(stored: Stored): BackupMaintenanceValue | undefined {
  if (stored.maintenance_generation === undefined || stored.maintenance_key === undefined) return;
  const { maintenance, copies } = stored;
  if (maintenance !== undefined && maintenance.write_seed === undefined) return;
  const parsed = backupMaintenanceValue.safeParse({
    record_version: 1,
    generation: stored.maintenance_generation,
    backup_key: stored.maintenance_key,
    maintenance: maintenance ?? null,
    copies: (copies ?? []).map(({ reason: _reason, ...copy }) => copy),
  });
  if (!parsed.success) throw new Error("invalid backup maintenance sync state");
  return parsed.data;
}

/** writes `stored` if nobody wrote since `revision`; a lost race throws. */
async function save(ctx: CoreContext, stored: Stored, revision: number | null): Promise<void> {
  if (stored.maintenance !== undefined && ctx.devices !== undefined && !await armedMaintenance(ctx, stored)) {
    stored.maintenance_generation ??= 1;
    stored.maintenance_key = stored.maintenance.backup_key.key;
    delete stored.maintenance;
  }
  const value = syncValue(stored);
  const tx = await ctx.store.begin();
  try {
    await tx.compareExchangeOpaque(STATE_KIND, STATE_ID, revision, {
      recordKind: STATE_KIND, id: STATE_ID, revision: revision === null ? 0 : revision + 1, updatedAt: ctx.clock.now(),
      deletedAt: null, version: 1, value: JSON.parse(JSON.stringify(stored)) as JsonValue,
    }, STATE_LIMITS);
    if (value) await ctx.syncStore.writeBackupMaintenance(value, tx);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

/** the relays this peer uses, in order; the first is the default hub. */
async function hubs(ctx: CoreContext): Promise<PeerKey[]> {
  if (!ctx.options.relay) return [];
  const result = await ctx.inbox.listApps();
  if (!result.ok) return [];
  return [...new Set(result.value
    .filter(app => app.relay?.provides === true && (ctx.relayUse[app.app] ?? "use") === "use")
    .map(app => app.relay!.key))];
}

/**
 * the datasets this peer backs up, without the control record.
 * assumption (CHAT): `identity` carries the identity key only until the device log is exported
 * (SEC-1); `friends` is the live accepted edges.
 */
async function datasets(ctx: CoreContext): Promise<Datasets> {
  const snapshot = await ctx.read();
  const friends = [...new Set(snapshot.edges
    .filter((edge) => edge.deleted_at == null && (edge.status === "accepted" || edge.status === "allowed"))
    .map((edge) => edge.peer_key as string))].sort();
  return {
    identity: { key: ctx.key },
    profile: JSON.parse(JSON.stringify(await readOwnProfile(ctx))) as unknown,
    friends: friends.map((peer) => ({ peer })),
  };
}

const digest = (value: Datasets) => hexEncode(blake3(canonicalJson(value)));
const datasetSizes = (value: Datasets) => Object.entries(value).map(([name, dataset]) => ({
  name, bytes: canonicalJson(dataset).length,
})).sort((left, right) => left.name.localeCompare(right.name));

/** a stable bundle identity id: the first 16 bytes of `blake3(identity key)`, as a v4 uuid. */
const identityId = (ctx: CoreContext) => uuidFrom(blake3(new TextEncoder().encode(ctx.key)).subarray(0, 16));

function bound(target: BackupTarget): string[] {
  const state = target.hub_slot_state as { bound?: unknown } | undefined;
  return Array.isArray(state?.bound) ? state.bound.filter((entry): entry is string => typeof entry === "string") : [];
}

/** one request and its answer with `hub`, after a hello that agrees on relay items v2. */
async function exchange(ctx: CoreContext, hub: PeerKey, message: RelayMessage): Promise<RelayMessage> {
  const session = await openSession(ctx, hub).catch(() => "unreachable" as const);
  if (typeof session === "string") throw new Refused({ code: "hub_unreachable" });
  try {
    if (session.version < 2) throw new Refused({ code: "hub_unreachable" });
    await session.send(message);
    const reply = await session.reply();
    if (reply === undefined) throw new Refused({ code: "hub_unreachable" });
    return reply;
  } catch (error) {
    throw error instanceof Refused ? error : new Refused({ code: "hub_unreachable" });
  } finally {
    session.close();
  }
}

/** builds the bundle and puts it at every hub of every target; updates `stored` on success. */
async function put(ctx: CoreContext, stored: Stored): Promise<void> {
  const key = stored.key === undefined ? undefined : fromBase64url(stored.key);
  if (stored.control === undefined || key === undefined) return;
  const control = structuredClone(stored.control);
  const sets = await datasets(ctx);
  const fresh = digest(sets);
  const now = ctx.clock.now();
  const seq = control.last_seq + 1;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await build({
      identity_id: identityId(ctx), created_at: now, generation: stored.generation, key: Uint8Array.from(key),
      slots: stored.slots, datasets: { ...sets, [CONTROL_DATASET]: { ...control, last_seq: seq, last_ok_at: now } },
    }, DatasetRegistry.standard(), DEFAULT_SIZE_POLICY, osBackupRng);
  } catch (error) {
    stored.reason = reasonOf(error);
    return;
  }
  let reason: BackupReason | undefined;
  let acked = 0;
  for (const target of control.targets) {
    for (const hub of target.hubs) {
      const header = relayHeaderAad({ suite: SUITE, kind: RELAY_LOCATOR_KIND, target: target.locator, slot: SLOT });
      const held = bound(target);
      const proof = await putProof(control, hub, header, bytes, seq, !held.includes(hub));
      try {
        const reply = await exchange(ctx, hub, {
          type: "haruspex:relay-put", v: 2, kind: RELAY_LOCATOR_KIND, target: target.locator, payload: base64url(bytes),
          suite: SUITE, ttl_ms: TTL_MS, slot: SLOT, proof,
        });
        if (reply.type !== "haruspex:relay-ack") reason = { code: "hub_unreachable" };
        else if (reply.result === "stored" || reply.result === "duplicate") {
          if (!held.includes(hub)) target.hub_slot_state = { bound: [...held, hub] };
          acked++;
        } else if (reply.reason === "too_large" || reply.reason === "quota_bytes") reason = { code: "bundle_too_large" };
        else if (reply.reason !== "rate_limited") {
          ctx.emergent("backup_refused", `a hub refused the backup: ${reply.reason ?? "refused"}`, hub);
          reason = { code: "hub_unreachable" };
        }
      } catch (error) {
        reason = reasonOf(error);
      }
    }
  }
  if (acked > 0) {
    control.last_seq = seq;
    control.last_ok_at = now;
    stored.digest = fresh;
  }
  stored.control = control;
  stored.reason = reason;
}

type Retracted = readonly (readonly [PeerKey, BackupReason | undefined])[];

/** asks every hub of every target to drop the slot; consumes one `seq`. one entry per hub. */
async function retract(ctx: CoreContext, control: ControlRecord): Promise<Retracted> {
  const seq = control.last_seq + 1;
  const results: [PeerKey, BackupReason | undefined][] = [];
  for (const target of control.targets) {
    for (const hub of target.hubs) {
      const proof = await retractProof(control, hub, target.locator, seq);
      const failed = await exchange(ctx, hub, {
        type: "haruspex:relay-retract", v: 2, kind: RELAY_LOCATOR_KIND, slot: SLOT, target: target.locator, proof,
      }).then(() => undefined, reasonOf);
      results.push([hub, failed]);
    }
  }
  control.last_seq = seq;
  return results;
}

const failure = (results: Retracted) =>
  results.reduce<BackupReason | undefined>((last, [, reason]) => reason ?? last, undefined);

/** the opt-out: retracts the bundle from its hubs and stops maintenance; kept across restarts. */
async function optOut(ctx: CoreContext): Promise<{ stored: Stored; retracted: Retracted }> {
  const { stored, revision } = await load(ctx);
  let retracted: Retracted = [];
  if (stored.control !== undefined) {
    if (stored.control.enabled) retracted = await retract(ctx, stored.control);
    stored.control.enabled = false;
  }
  stored.opted_out = true;
  stored.armed_at = undefined;
  stored.reason = failure(retracted);
  await save(ctx, stored, revision);
  ctx.options.onChange?.();
  return { stored, retracted };
}

/** a fresh code, dataset key, write key and slot for `hub` at `generation`. */
async function fresh(stored: Stored, hub: PeerKey, generation: number): Promise<string> {
  const rng = osBackupRng;
  const code = generateRecoveryCode(rng);
  const key = rng.draw(32);
  const control = newControlRecord(rng);
  const unlock: Unlock = { kind: "recovery_code", code };
  const slot = await addSlot(unlock, generation, key, rng);
  if (stored.control !== undefined) control.last_seq = stored.control.last_seq;
  control.targets = [{ slot_id: slot.slot_id, kind: "recovery_code", locator: await locator(unlock), hubs: [hub] }];
  stored.opted_out = false;
  stored.control = control;
  stored.key = base64url(key);
  stored.generation = generation;
  stored.slots = [slot];
  stored.digest = undefined;
  stored.reason = undefined;
  return recoveryCodeText(code);
}

async function status(ctx: CoreContext, stored: Stored): Promise<BackupStatus> {
  const relays = await hubs(ctx);
  const control = enabled(stored);
  const state: BackupState = stored.opted_out ? "opted_out" : control ? "on" : relays.length === 0 ? "no_hub" : "off";
  return {
    state,
    hub: stored.control?.targets[0]?.hubs[0] ?? (stored.opted_out ? undefined : relays[0]) ?? null,
    lastOkAt: stored.control?.last_ok_at ?? null,
    seq: stored.control?.last_seq ?? 0,
    generation: stored.generation,
    pending: control !== undefined && stored.digest !== digest(await datasets(ctx)),
    reason: stored.reason ?? null,
  };
}

const MAX_PRINTED_HUBS = 8;

/** where the recovery code stands: this device's own code first, else any armed one, else the newest. */
async function codeState(ctx: CoreContext): Promise<RecoveryCodeState> {
  const set = (await ctx.devices?.readOwn())?.set;
  const own = (await load(ctx)).stored.maintenance?.backup_key.key;
  const entries = set?.backup ?? [];
  const entry = entries.find(({ key }) => key === own) ?? entries.find(({ status }) => status === "armed") ??
    entries.reduce<typeof entries[number] | undefined>((last, next) => !last || next.addedAt >= last.addedAt ? next : last, undefined);
  if (entry === undefined) return { state: "none", key: null, addedAt: null, stale: false };
  const stale = entry.status === "armed" &&
    (set?.devices.some(({ removedAt }) => removedAt !== null && removedAt >= entry.addedAt) ?? false);
  return { state: entry.status, key: entry.key, addedAt: entry.addedAt, stale };
}

/**
 * arms a new backup key in device history, queues the arm to the same witnesses as a removal
 * and keeps the maintenance material. the code and the seed are erased; the string is returned once.
 */
async function makeCode(ctx: CoreContext): Promise<{ text: string; maintenance: BackupMaintenance }> {
  const devices = ctx.options.devices;
  if (ctx.devices === undefined || devices === undefined) throw new Refused({ code: "device_not_active" });
  const armed = await armBackupKey(devices.identity, (await hubs(ctx)).slice(0, MAX_PRINTED_HUBS), osBackupRng);
  try {
    const result = await ctx.devices.changeBackup(ctx.options.signer, { arm: ed25519Signer(armed.seed) });
    if (!result.ok) throw new Refused({ code: result.reason === "not_active" ? "device_not_active" : "failed" }, result.detail);
    const text = recoveryString(armed.code, armed.maintenance.hubs);
    const { stored, revision } = await load(ctx);
    stored.maintenance_generation = (stored.maintenance_generation ?? 0) + 1;
    stored.maintenance_key = armed.maintenance.backup_key.key;
    stored.maintenance = {
      ...armed.maintenance, wrap_key: base64url(armed.maintenance.wrap_key), write_seed: base64url(osBackupRng.draw(32)),
    };
    await save(ctx, stored, revision);
    if (result.op) await queueRemoval(ctx, result.op);
    ctx.options.onChange?.();
    return { text, maintenance: armed.maintenance };
  } finally {
    armed.code.fill(0);
    armed.seed.fill(0);
  }
}

/** forgets the stored maintenance when it is still `key`'s. */
async function forget(ctx: CoreContext, key: string): Promise<void> {
  const { stored, revision } = await load(ctx);
  if (stored.maintenance?.backup_key.key !== key) return;
  stored.maintenance_generation ??= 1;
  stored.maintenance_key = key as PeerKey;
  delete stored.maintenance;
  await save(ctx, stored, revision);
}

// app copies of the backup file (docs/haruspex-backup-file-spec.md, "saving copies and choosing
// apps"; decisions D32 to D37): each app offering a relay hub gets its own off-by-default switch.
// switching on puts exactly the sealed bytes of one small snapshot at the recovery code's locator
// in that app's relay hub; switching off retracts that copy and shows "removing" until the hub
// answers. a new code moves every copy to its new locator and write key, and the old copies are
// retracted. the recovery string's printed hubs find a copy again. the twin of rust's
// `peer/core/backup/copies.rs`.

/** the apps whose relay hub this peer uses, by app name. */
async function offered(ctx: CoreContext): Promise<(readonly [string, PeerKey])[]> {
  if (!ctx.options.relay) return [];
  const result = await ctx.inbox.listApps();
  if (!result.ok) return [];
  return result.value
    .filter(app => app.relay?.provides === true && (ctx.relayUse[app.app] ?? "use") === "use")
    .map(app => [app.app, app.relay!.key] as const);
}

/** the stored maintenance when its backup key is still armed. */
async function armedMaintenance(ctx: CoreContext, stored: Stored): Promise<StoredMaintenance | undefined> {
  const maintenance = stored.maintenance;
  if (maintenance === undefined) return undefined;
  const set = (await ctx.devices?.readOwn())?.set;
  return set?.backup?.some(({ key, status }) => key === maintenance.backup_key.key && status === "armed") ? maintenance : undefined;
}

async function copiesView(ctx: CoreContext, stored: Stored): Promise<BackupCopies> {
  const current = stored.maintenance?.locator;
  const copies: BackupCopy[] = (stored.copies ?? []).map((copy) => {
    const live = copy.placed.find(({ locator }) => locator === current);
    const leftover = copy.placed.some(({ locator }) => !copy.on || locator !== current);
    const state: BackupCopyState = copy.on ? (!leftover && live?.saved_at !== undefined ? "saved" : "saving")
      : leftover ? "removing" : "off";
    return { app: copy.app, hub: copy.hub, state, savedAt: live?.saved_at ?? null, reason: copy.reason ?? null };
  });
  for (const [app, hub] of await offered(ctx)) {
    if (!copies.some((copy) => copy.app === app)) copies.push({ app, hub, state: "off", savedAt: null, reason: null });
  }
  copies.sort((left, right) => left.app < right.app ? -1 : left.app > right.app ? 1 : 0);
  const selected = (stored.copies ?? []).filter(({ on }) => on).map(({ hub }) => hub);
  const codeStale = stored.maintenance !== undefined && selected.length > 0 &&
    !stored.maintenance.hubs.some((hub) => selected.includes(hub));
  return { copies, codeStale };
}

/** the write key as a control record, which signs put and retract proofs. */
const copySigner = (placed: Placed): ControlRecord => ({ ...newControlRecord(osBackupRng), write_seed: placed.write_seed });

async function putCopy(
  ctx: CoreContext, hub: PeerKey, app: string, placed: Placed, bytes: Uint8Array<ArrayBuffer>, now: number, contentDigest: string,
): Promise<BackupReason | undefined> {
  const seq = placed.seq + 1;
  placed.seq = seq;
  const header = relayHeaderAad({ suite: SUITE, kind: RELAY_LOCATOR_KIND, target: placed.locator, slot: SLOT });
  const proof = await putProof(copySigner(placed), hub, header, bytes, seq, !placed.bound);
  try {
    const reply = await exchange(ctx, hub, {
      type: "haruspex:relay-put", v: 2, kind: RELAY_LOCATOR_KIND, target: placed.locator, payload: base64url(bytes),
      suite: SUITE, ttl_ms: TTL_MS, slot: SLOT, app, proof,
    });
    if (reply.type !== "haruspex:relay-ack") return { code: "hub_unreachable" };
    if (reply.result === "stored" || reply.result === "duplicate") {
      placed.bound = true;
      placed.saved_at = now;
      placed.digest = contentDigest;
      return undefined;
    }
    if (reply.reason === "too_large" || reply.reason === "quota_bytes") return { code: "bundle_too_large" };
    ctx.emergent("backup_refused", `a hub refused the backup copy: ${reply.reason ?? "refused"}`, hub);
    return { code: "hub_unreachable" };
  } catch (error) {
    return reasonOf(error);
  }
}

async function retractCopy(ctx: CoreContext, hub: PeerKey, placed: Placed): Promise<BackupReason | undefined> {
  const seq = placed.seq + 1;
  placed.seq = seq;
  const proof = await retractProof(copySigner(placed), hub, placed.locator, seq);
  return exchange(ctx, hub, {
    type: "haruspex:relay-retract", v: 2, kind: RELAY_LOCATOR_KIND, slot: SLOT, target: placed.locator, proof,
  }).then(() => undefined, reasonOf);
}

/**
 * puts the current snapshot at every selected app that needs it and retracts every copy no longer
 * wanted. one snapshot is sealed per pass, so every app gets exactly the same bytes.
 */
async function reconcileCopies(ctx: CoreContext): Promise<void> {
  const { stored, revision } = await load(ctx);
  if ((stored.copies?.length ?? 0) === 0) return;
  const copies = stored.copies ?? [];
  const now = ctx.clock.now();
  // a code made before app copies has no write key yet.
  if (stored.maintenance !== undefined) stored.maintenance.write_seed ??= base64url(osBackupRng.draw(32));
  const maintenance = await armedMaintenance(ctx, stored);
  const current = maintenance?.write_seed === undefined ? undefined
    : { locator: maintenance.locator, seed: maintenance.write_seed };
  // retract first: an off switch or an old code's copy is never put again.
  for (const copy of copies) {
    const kept: Placed[] = [];
    for (const placed of copy.placed) {
      if (copy.on && placed.locator === current?.locator) {
        kept.push(placed);
        continue;
      }
      const reason = await retractCopy(ctx, copy.hub, placed);
      copy.reason = reason;
      if (reason !== undefined) kept.push(placed);
    }
    copy.placed = kept;
  }
  stored.copies = copies.filter((copy) => copy.on || copy.placed.length > 0);
  const selected = stored.copies.filter(({ on }) => on);
  const opened = maintenance && fromStored(maintenance);
  if (opened !== undefined && current !== undefined && selected.length > 0) {
    let sealed: Awaited<ReturnType<typeof exportBackupFile>> | BackupReason;
    try {
      sealed = await exportBackupFile(ctx, "small", opened, [...new Set(selected.map(({ hub }) => hub))]);
    } catch (error) {
      sealed = reasonOf(error);
    } finally {
      opened.wrap_key.fill(0);
    }
    const due = (copy: StoredCopy) => {
      if (!copy.on) return false;
      const placed = copy.placed.find(({ locator }) => locator === current.locator);
      return placed?.digest !== ("code" in sealed ? undefined : sealed.contentDigest) ||
        placed?.saved_at === undefined || now - placed.saved_at >= REFRESH_MS;
    };
    for (const copy of stored.copies) {
      if (!due(copy)) continue;
      if ("code" in sealed) {
        copy.reason = sealed;
        continue;
      }
      let placed = copy.placed.find(({ locator }) => locator === current.locator);
      if (placed === undefined) {
        placed = { locator: current.locator, write_seed: current.seed, seq: 0, bound: false };
        copy.placed.unshift(placed);
      }
      copy.reason = await putCopy(ctx, copy.hub, copy.app, placed, sealed.bytes, now, sealed.contentDigest);
    }
  }
  if (stored.copies.length === 0) delete stored.copies;
  await save(ctx, stored, revision);
  ctx.options.onChange?.();
}

export function createBackup(ctx: () => Promise<CoreContext>) {
  let tail: Promise<unknown> = Promise.resolve();
  let cancel: Cancel = () => undefined;
  let cancelCopyRefresh: Cancel = () => undefined;
  let stopped = false;

  /** backup steps run one at a time, so the stored revision only races a lost write. */
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  }

  /** re-arms the maintenance timer at the next floor boundary; the armed time retires older timers. */
  async function arm(current: CoreContext): Promise<void> {
    const { stored, revision } = await load(current);
    const control = enabled(stored);
    if (control === undefined || stopped) return;
    const now = current.clock.now();
    const at = Math.max((control.last_ok_at ?? now) + control.interval_floor_ms, now + control.interval_floor_ms);
    stored.armed_at = at;
    await save(current, stored, revision);
    cancel();
    cancel = current.clock.schedule(UnixMillisSchema.parse(at), () => {
      current.track(serial(() => maintain(current, at)));
    });
  }

  async function armCopyRefresh(current: CoreContext): Promise<void> {
    if (stopped) return;
    cancelCopyRefresh();
    const at = UnixMillisSchema.parse(current.clock.now() + COPY_CHECK_MS);
    cancelCopyRefresh = current.clock.schedule(at, () => {
      current.track(serial(async () => {
        try {
          await reconcileCopies(current);
        } catch (error) {
          current.emergent("backup_failed", error instanceof Error ? error.message : String(error));
        } finally {
          await armCopyRefresh(current);
        }
      }));
    });
  }

  /** puts when the datasets changed (or a month passed) and the floor since the last acked put has passed. */
  async function maintain(current: CoreContext, at: number): Promise<void> {
    const { stored, revision } = await load(current);
    const control = enabled(stored);
    if (control === undefined || stored.armed_at !== at) return;
    const now = current.clock.now();
    const last = control.last_ok_at;
    const changed = stored.digest !== digest(await datasets(current));
    const stale = last === undefined || now - last >= REFRESH_MS;
    const floored = last === undefined || now - last >= control.interval_floor_ms;
    if ((changed || stale) && floored) {
      await put(current, stored);
      await save(current, stored, revision);
      current.options.onChange?.();
    }
    await arm(current);
  }

  function step<T>(work: (current: CoreContext) => Promise<T>): Promise<BackupResult<T>> {
    return serial(async () => {
      try {
        return { ok: true as const, value: await work(await ctx()) };
      } catch (error) {
        return backupFailure(reasonOf(error), error instanceof Refused ? error.detail : error instanceof BackupError ? undefined
          : error instanceof Error ? error.message : String(error));
      }
    });
  }

  const api: PeerBackup = {
    status: () => step(async (current) => status(current, (await load(current)).stored)),
    usage: () => step(async (current): Promise<BackupUsage> => {
      const { stored } = await load(current);
      const control = enabled(stored);
      const targetHubs = [...new Set(
        (stored.control?.targets.flatMap(({ hubs: target }) => target) ?? await hubs(current)).map((hub) => hub),
      )];
      const sets = control === undefined ? {} : await datasets(current);
      const datasetsByName = control === undefined ? [] : datasetSizes(sets);
      const used = datasetsByName.reduce((sum, dataset) => sum + dataset.bytes, 0);
      const reports = await Promise.all(targetHubs.map(async (hub) => {
        const reply = await exchange(current, hub, { type: "haruspex:relay-info", v: 2 });
        if (reply.type !== "haruspex:relay-limits") throw new Refused({ code: "hub_unreachable" });
        const limits = reply.kinds[RELAY_LOCATOR_KIND];
        const remaining = limits?.quota_remaining?.bytes;
        return {
          hub, used,
          ...(remaining === undefined ? {} : { allowed: used + remaining }),
          ...(limits === undefined ? {} : { bundleCap: limits.max_payload_bytes }),
          datasets: datasetsByName,
        };
      }));
      return { hubs: reports };
    }),
    // assumption (CHAT): "default on once a key source exists" means the app calls this when
    // setup finishes; the facade does not turn itself on, since the code must be shown once.
    enable: (hub) => step(async (current): Promise<BackupEnabled> => {
      const parsed = hub === undefined ? undefined : parsePeerKey(hub);
      if (parsed && !parsed.ok) throw new Error("invalid hub peer key");
      const { stored, revision } = await load(current);
      if (enabled(stored)) return { recoveryCode: null, status: await status(current, stored) };
      const chosen = parsed?.peer_key ?? (await hubs(current))[0];
      if (chosen === undefined) throw new Refused({ code: "no_hub" });
      const code = await fresh(stored, chosen, stored.generation + 1);
      await put(current, stored);
      await save(current, stored, revision);
      await arm(current);
      current.options.onChange?.();
      return { recoveryCode: code, status: await status(current, stored) };
    }),
    disable: () => step(async (current) => {
      const { stored } = await optOut(current);
      cancel();
      return status(current, stored);
    }),
    rotate: () => step(async (current): Promise<BackupEnabled> => {
      const { stored, revision } = await load(current);
      const control = enabled(stored);
      if (control === undefined) throw new Refused({ code: "failed" });
      const hub = control.targets[0]?.hubs[0];
      if (hub === undefined) throw new Refused({ code: "no_hub" });
      const retracted = failure(await retract(current, control));
      const code = await fresh(stored, hub, stored.generation + 1);
      await put(current, stored);
      stored.reason ??= retracted;
      await save(current, stored, revision);
      await arm(current);
      current.options.onChange?.();
      return { recoveryCode: code, status: await status(current, stored) };
    }),
    restore: (text) => step(async (current): Promise<BackupRestored> => {
      const unlock: Unlock = { kind: "recovery_code", code: parseRecoveryCode(text) };
      const relays = await hubs(current);
      if (relays.length === 0) throw new Refused({ code: "no_hub" });
      const target = await locator(unlock);
      let reached = false;
      let failure: BackupReason = { code: "backup_not_found" };
      for (const hub of relays) {
        const reply = await exchange(current, hub, { type: "haruspex:relay-get", v: 2, by: "locator", kind: RELAY_LOCATOR_KIND, target })
          .catch(() => undefined);
        if (reply?.type !== "haruspex:relay-items") continue;
        reached = true;
        for (const item of reply.items.filter(({ kind }) => kind === RELAY_LOCATOR_KIND)) {
          const bytes = fromBase64url(item.payload);
          if (bytes === undefined) {
            failure = { code: "bundle_invalid" };
            continue;
          }
          try {
            const imported = await importBundle(bytes, unlock, DatasetRegistry.standard(), DEFAULT_SIZE_POLICY);
            const friends = imported.datasets.friends;
            return {
              identityId: imported.identity_id, createdAt: imported.created_at, generation: imported.generation,
              friends: Array.isArray(friends) ? friends.length : 0, datasets: imported.datasets,
            };
          } catch (error) {
            failure = reasonOf(error);
          }
        }
      }
      throw new Refused(reached ? failure : { code: "hub_unreachable" });
    }),
    exportFile: (scope) => step(async (current): Promise<BackupFile> => {
      if (scope !== "small" && scope !== "full") throw new Error("invalid backup scope");
      const { stored } = await load(current);
      let maintenance = stored.maintenance && fromStored(stored.maintenance);
      const set = (await current.devices?.readOwn())?.set;
      const armed = set?.backup?.some(({ key, status }) => key === maintenance?.backup_key.key && status === "armed");
      let recoveryCode: string | null = null;
      if (!armed || maintenance === undefined) {
        const made = await makeCode(current);
        recoveryCode = made.text;
        maintenance = made.maintenance;
      }
      try {
        const { bytes, summary } = await exportBackupFile(current, scope, maintenance, await hubs(current));
        return { bytes, recoveryCode, scope, summary };
      } catch (error) {
        // a code nobody saw must not stay current, so the next export makes one it can show.
        if (recoveryCode !== null) await forget(current, maintenance.backup_key.key);
        throw error;
      } finally {
        maintenance.wrap_key.fill(0);
      }
    }),
    recoveryCode: () => step(codeState),
    newRecoveryCode: () => step(async (current) => {
      const { text, maintenance } = await makeCode(current);
      maintenance.wrap_key.fill(0);
      return text;
    }),
    revokeRecoveryCode: () => step(async (current) => {
      const state = await codeState(current);
      if (state.state !== "armed" || state.key === null || current.devices === undefined) {
        throw new Refused({ code: "failed" }, "there is no recovery code to remove");
      }
      const result = await current.devices.changeBackup(current.options.signer, { revoke: state.key });
      if (!result.ok) throw new Refused({ code: result.reason === "not_active" ? "device_not_active" : "failed" }, result.detail);
      await forget(current, state.key);
      if (result.op) await queueRemoval(current, result.op);
      current.options.onChange?.();
      return codeState(current);
    }),
    importFile: (bytes, text) => step(async (current): Promise<BackupImported> => {
      const opened = await openBackup(bytes, text);
      opened.code.fill(0);
      const { payload, scope } = opened;
      if (payload.identity !== current.key) throw new Refused({ code: "wrong_account" }, "this backup belongs to another account");
      await queueRecovery(current, payload.device_ops,
        [...payload.friends.map(({ peer }) => peer), ...payload.apps.map(({ authority }) => authority)]);
      const result = await importChat(current.store, current.key, "chat" in payload ? payload.chat : []);
      if (result.threads > 0) current.options.onChange?.();
      return { scope, createdAt: payload.created_at, ...result };
    }),
    copies: () => step(async (current) => copiesView(current, (await load(current)).stored)),
    setCopy: (app, on) => step(async (current): Promise<BackupCopyChanged> => {
      const choices = await offered(current);
      const { stored, revision } = await load(current);
      const copies = stored.copies ?? [];
      const known = copies.find((copy) => copy.app === app);
      const choice = choices.find(([name]) => name === app);
      if (known !== undefined) known.on = on;
      else if (choice === undefined) throw new Refused({ code: "no_hub" }, "this app does not offer to keep a backup");
      else if (!on) return { recoveryCode: null, copies: await copiesView(current, stored) };
      else copies.push({ app, hub: choice[1], on, placed: [] });
      stored.copies = copies;
      await save(current, stored, revision);
      let recoveryCode: string | null = null;
      if (on && await armedMaintenance(current, stored) === undefined) {
        const made = await makeCode(current);
        made.maintenance.wrap_key.fill(0);
        recoveryCode = made.text;
      }
      await reconcileCopies(current);
      return { recoveryCode, copies: await copiesView(current, (await load(current)).stored) };
    }),
    refreshCopies: () => step(async (current) => {
      await reconcileCopies(current);
      return copiesView(current, (await load(current)).stored);
    }),
    findCopy: (text) => step(async (current): Promise<BackupCopyFound> => {
      const { code, hubs: printed } = parseRecoveryString(text);
      const target = await locator({ kind: "recovery_code", code });
      code.fill(0);
      if (printed.length === 0) throw new Refused({ code: "no_hub" });
      let reached = false;
      let failure: BackupReason = { code: "backup_not_found" };
      for (const hub of printed) {
        const reply = await exchange(current, hub, { type: "haruspex:relay-get", v: 2, by: "locator", kind: RELAY_LOCATOR_KIND, target })
          .catch(() => undefined);
        if (reply?.type !== "haruspex:relay-items") continue;
        reached = true;
        for (const item of reply.items.filter(({ kind }) => kind === RELAY_LOCATOR_KIND)) {
          const bytes = fromBase64url(item.payload);
          if (bytes === undefined) {
            failure = { code: "bundle_invalid" };
            continue;
          }
          try {
            (await openBackup(bytes, text)).code.fill(0);
            return { bytes, hub };
          } catch (error) {
            failure = reasonOf(error);
          }
        }
      }
      throw new Refused(reached ? failure : { code: "hub_unreachable" });
    }),
  };

  return {
    api,
    /** erase: opts this device's backup out; one entry per hub, with the reason it did not answer. */
    retractForErase: (current: CoreContext) => serial(async () => {
      const { retracted } = await optOut(current);
      const { stored, revision } = await load(current);
      if (stored.copies?.length) {
        stored.copies = stored.copies.map((copy) => ({ ...copy, on: false }));
        await save(current, stored, revision);
        await reconcileCopies(current);
      }
      cancel();
      cancelCopyRefresh();
      return retracted;
    }),
    /** arms maintenance when backup is on; called once as the peer opens. */
    start(current: CoreContext) {
      stopped = false;
      current.track(serial(() => arm(current)).catch((error: unknown) => {
        current.emergent("backup_failed", error instanceof Error ? error.message : String(error));
      }));
      current.track(serial(() => armCopyRefresh(current)).catch((error: unknown) => {
        current.emergent("backup_failed", error instanceof Error ? error.message : String(error));
      }));
    },
    stop() {
      stopped = true;
      cancel();
      cancelCopyRefresh();
    },
  };
}
