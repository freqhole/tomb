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
  backupFailure, type BackupEnabled, type BackupReason, type BackupResult, type BackupRestored, type BackupState,
  type BackupStatus, type BackupUsage, type PeerBackup,
} from "../../backup.js";
import type { CoreContext } from "../context.js";
import { readOwnProfile } from "../profile/index.js";
import { openSession } from "../relay/session.js";

const STATE_KIND = "backup_state";
const STATE_ID = RecordIdSchema.parse("local");
/** the state keeps slots and the control record; larger than the default limits. */
const STATE_LIMITS: RecordLimits = { maxBytes: 256 * 1024, maxDepth: 8 };
const SUITE = "key-1";
const SLOT = "bundle";
/** a bundle is put again at least monthly, so the hub's 90-day ttl never lapses. */
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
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
}

/** a reason carried out of a step as an exception, so the step stops where rust returns `Err`. */
class Refused extends Error {
  constructor(readonly reason: BackupReason) {
    super(reason.code);
  }
}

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
  return {
    stored: { ...value, opted_out: value.opted_out ?? false, generation: value.generation ?? 0, slots: value.slots ?? [] },
    revision: row?.revision ?? null,
  };
}

/** writes `stored` if nobody wrote since `revision`; a lost race throws. */
async function save(ctx: CoreContext, stored: Stored, revision: number | null): Promise<void> {
  const tx = await ctx.store.begin();
  try {
    await tx.compareExchangeOpaque(STATE_KIND, STATE_ID, revision, {
      recordKind: STATE_KIND, id: STATE_ID, revision: revision === null ? 0 : revision + 1, updatedAt: ctx.clock.now(),
      deletedAt: null, version: 1, value: JSON.parse(JSON.stringify(stored)) as JsonValue,
    }, STATE_LIMITS);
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

export function createBackup(ctx: () => Promise<CoreContext>) {
  let tail: Promise<unknown> = Promise.resolve();
  let cancel: Cancel = () => undefined;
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
        return backupFailure(reasonOf(error), error instanceof Refused || error instanceof BackupError ? undefined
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
    // TODO: the TS core has no file export yet; it fails closed until it reaches parity.
    exportFile: async () => backupFailure({ code: "failed" }, "backup file export is not available in this runtime"),
  };

  return {
    api,
    /** erase: opts this device's backup out; one entry per hub, with the reason it did not answer. */
    retractForErase: (current: CoreContext) => serial(async () => {
      const { retracted } = await optOut(current);
      cancel();
      return retracted;
    }),
    /** arms maintenance when backup is on; called once as the peer opens. */
    start(current: CoreContext) {
      stopped = false;
      current.track(serial(() => arm(current)).catch((error: unknown) => {
        current.emergent("backup_failed", error instanceof Error ? error.message : String(error));
      }));
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
