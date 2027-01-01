import type { DeviceOp, DeviceOptions } from "../devices/ops.js";
import type { DeviceApp } from "../devices/schema.js";
import { deriveDeviceSet, hasDeviceOpProof, MAX_DEVICE_HISTORY } from "../devices/replay/index.js";
import { admitDeviceOps } from "../devices/store.js";
import type { PeerKey } from "../identity/index.js";
import { memoizeVerify } from "../identity/memoize-verify.js";
import { verifySignature } from "../identity/verify-signature.js";
import type { Clock } from "../peer/ports.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import type { Stream, Transport } from "../transport/ports.js";
import type { SyncRecord } from "./merge.js";
import { activeDevice, syncSession, type Hello } from "./session.js";
import type { SyncItem } from "./messages.js";
import { parseSyncRecord, type DevicePlatform } from "./records.js";
import type { createSyncStore, SyncApplyResult } from "./store.js";

export interface DeviceSyncOptions {
  readonly siblings?: readonly PeerKey[];
  /** the coarse platform kept in this device's activity entry; "other" when absent. */
  readonly platform?: DevicePlatform;
  /** the app this device runs, kept in its own private appearance for its siblings; see `deviceAppFields`. */
  readonly app?: DeviceApp;
}

export type SyncFinding = { peer: PeerKey } & SyncItem & (
  | { code: "sync_clock_skew"; reportedBySibling: boolean; ahead: number }
  /** a sibling sent another device's own entry; only the device itself may write it. */
  | { code: "sync_record_not_own" }
);

export function createSyncHandler(
  devices: DeviceOptions,
  { siblings: seeds = [] }: DeviceSyncOptions,
  transport: Pick<Transport, "self" | "dial">,
  clock: Clock,
  store: ReturnType<typeof createSyncStore>,
  events: {
    finding(finding: SyncFinding): void;
    refused(peer: PeerKey): void;
    ignored(peer: PeerKey, count: number): void;
    rejected(peer: PeerKey, count: number): void;
    overQuota(peer: PeerKey, count: number): void;
    truncated(peer: PeerKey, count: number): void;
    applied(records: readonly SyncRecord[], endings: Readonly<SyncApplyResult["friendshipEndings"]>): Promise<void>;
    connected?(peer: PeerKey, receivedAvatar: unknown): void;
    authorityChanged?(): Promise<boolean>;
    serialize?<T>(work: () => Promise<T>): Promise<T>;
  },
  /** the other active devices of the own identity, so a newly linked sibling is dialed too. */
  others: () => Promise<readonly PeerKey[]> = () => Promise.resolve([]),
) {
  const { identity, ops, verify = memoizeVerify(verifySignature),
    derive = (ref, history) => deriveDeviceSet(ref, history, verify) } = devices;
  const self = transport.self;
  const siblings = new Set<PeerKey>();
  const streams = new Set<Stream>();
  let closed = false;
  let operationTail = Promise.resolve();
  let lastSync: number | null = null;
  const serialize = events.serialize ?? (<T>(work: () => Promise<T>) => work());

  async function authority(peer: PeerKey) {
    if (closed || peer === self) return;
    const known = await ops.list(identity);
    if (!known.length) return;
    const set = await derive(identity, known);
    if (activeDevice(set, identity, self) && activeDevice(set, identity, peer)) return set;
  }
  const allowed = async (peer: PeerKey) => Boolean(await authority(peer));

  async function run(peer: PeerKey, stream: Stream, incoming?: { frames: AsyncIterator<Uint8Array>; hello: Hello }, push?: SyncRecord) {
    let receivedAvatar: unknown;
    streams.add(stream);
    const timeout = clock.schedule(UnixMillisSchema.parse(clock.now() + 30_000), () => stream.close());
    const session = syncSession({
      identity, self,
      allowed: () => allowed(peer),
      async list() {
        const rows = await store.list();
        const valid = rows.filter((row) => parseSyncRecord(row) !== undefined);
        if (valid.length < rows.length) events.ignored(peer, rows.length - valid.length);
        // a sibling accepts an activity entry only from the device it describes, so offer only this one's.
        return valid.filter(({ kind, record }) => kind !== "device_activity" || record.id === self);
      },
      async apply(batch, kinds) {
        const result = await serialize(async () => {
          const set = await authority(peer);
          if (!set) throw new Error("device sync counterparty is not active");
          return store.apply(batch, peer, kinds, new Set(set.devices.map(({ key }) => key)));
        });
        if (result.ignored) events.ignored(peer, result.ignored);
        for (const item of result.notOwn) events.finding({ ...item, code: "sync_record_not_own", peer });
        if (result.truncated) events.truncated(peer, result.truncated);
        if (result.accepted.length) {
          const own = result.accepted.find(({ kind }) => kind === "own_profile");
          if (own) receivedAvatar = own.record.avatar;
          await events.applied(result.accepted, result.friendshipEndings);
        }
        return result;
      },
      operations: () => ops.list(identity),
      async admitOperations(received) {
        const work = operationTail.then(() => serialize(async () => {
          if (!await allowed(peer)) throw new Error("device sync counterparty is not active");
          const known = await ops.list(identity);
          const ids = new Set(known.map(({ id }) => id));
          const proved = [];
          for (const op of received) {
            if (ids.has(op.id) || op.statement.identity !== identity || !await hasDeviceOpProof(op, verify)) continue;
            proved.push(op);
            ids.add(op.id);
          }
          let next: readonly DeviceOp[] = proved;
          if (ids.size > MAX_DEVICE_HISTORY) {
            const preview = await admitDeviceOps(identity, known, next, devices.limits, verify);
            if (preview.refused.length) events.overQuota(peer, preview.refused.length);
            next = preview.accepted;
          }
          let rejectedCount = 0;
          for (let pass = 0; pass < 2 && next.length; pass++) {
            const set = await derive(identity, [...known, ...next]);
            if (set.identity !== identity) throw new Error("device sync operation identity mismatch");
            const rejected = new Set(set.rejected.map(({ id }) => id));
            const accepted = next.filter(({ id }) => !rejected.has(id));
            rejectedCount += next.length - accepted.length;
            if (accepted.length === next.length) break;
            next = accepted;
          }
          if (rejectedCount) events.rejected(peer, rejectedCount);
          if (next.length) {
            const { refused, invalid } = await ops.add(identity, next, devices.limits, verify);
            if (refused.length) events.overQuota(peer, refused.length);
            if (invalid.length) events.rejected(peer, invalid.length);
            if (await events.authorityChanged?.()) throw new Error("this identity is retired");
          }
        }));
        operationTail = work.then(() => undefined, () => undefined);
        await work;
      },
      skew(items, reportedBySibling) {
        for (const item of items) events.finding({ ...item, code: "sync_clock_skew", peer, reportedBySibling });
      },
    }, stream, incoming?.frames);
    try {
      if (incoming) await session.answer(incoming.hello);
      else if (!await session.dial(push)) return;
      siblings.add(peer);
      lastSync = clock.now();
      events.connected?.(peer, receivedAvatar);
    } finally {
      timeout();
      stream.close();
      streams.delete(stream);
    }
  }

  async function dial(peer: PeerKey, push?: SyncRecord) {
    if (!await allowed(peer)) {
      siblings.delete(peer);
      return;
    }
    const result = await transport.dial(peer);
    if (result.ok) await run(peer, result.stream, undefined, push);
    else siblings.delete(peer);
  }

  return {
    async accept(peer: PeerKey, stream: Stream, frames: AsyncIterator<Uint8Array>, hello: Hello) {
      if (!await allowed(peer)) {
        events.refused(peer);
        stream.close();
        return;
      }
      await run(peer, stream, { frames, hello });
    },
    async refresh() {
      const peers = new Set([...seeds, ...await others(), ...siblings]);
      peers.delete(self);
      await Promise.all([...peers].map((peer) => dial(peer)));
    },
    async push(records: readonly SyncRecord[]) {
      for (const record of records) {
        if (parseSyncRecord(record)) await Promise.all([...siblings].map((peer) => dial(peer, record)));
        else for (const peer of siblings) events.ignored(peer, 1);
      }
    },
    lastSync: () => lastSync,
    close() {
      closed = true;
      for (const stream of streams) stream.close();
      siblings.clear();
    },
  };
}
