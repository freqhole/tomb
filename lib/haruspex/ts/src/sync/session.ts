import type { DeviceOp, DeviceSet, IdentityRef } from "../devices/ops.js";
import type { PeerKey } from "../identity/index.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry } from "../protocol/codec.js";
import { negotiate } from "../protocol/features.js";
import type { CoreMessage } from "../protocol/messages.js";
import type { Stream } from "../transport/ports.js";
import { DEVICE_SYNC_FEATURE, DEVICE_SYNC_VERSION, LABEL_CLOCKS_VERSION, MAX_SUMMARY_ITEMS, MAX_SYNC_BYTES, MAX_SYNC_RECORDS,
  syncByteLength, syncKinds, syncMessageKinds, type SummaryItem, type SyncItem, type SyncMessage } from "./messages.js";
import { diffSummary, itemKey } from "./summary.js";
import type { SyncKind, SyncRecord } from "./merge.js";
import type { SyncApplyResult } from "./store.js";

export type Hello = Extract<CoreMessage, { type: "hello" | "hello-ok" }>;
type Skew = SyncApplyResult["skew"];
type Message = CoreMessage | SyncMessage;
const features = { [DEVICE_SYNC_FEATURE]: DEVICE_SYNC_VERSION };
const agreedVersion = (message: Hello) => negotiate(features, message.capabilities.features).supports(DEVICE_SYNC_FEATURE);

export function offersSync(message: CoreMessage | undefined): message is Hello {
  return (message?.type === "hello" || message?.type === "hello-ok") && agreedVersion(message) !== undefined;
}

export function activeDevice(set: DeviceSet, identity: IdentityRef, device: PeerKey): boolean {
  return !set.retired && set.identity === identity && set.devices.some(({ key, status }) => key === device && status === "active");
}

function pages<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const cost = syncByteLength(item) + 1;
    if (batch.length === size || bytes + cost > MAX_SYNC_BYTES - 1024) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += cost;
  }
  if (batch.length) out.push(batch);
  return out;
}

export interface SessionPorts {
  readonly identity: IdentityRef;
  readonly self: PeerKey;
  allowed(): Promise<boolean>;
  list(): Promise<readonly SyncRecord[]>;
  apply(records: readonly unknown[], kinds: readonly SyncKind[]): Promise<SyncApplyResult>;
  operations(): Promise<readonly DeviceOp[]>;
  admitOperations(ops: readonly DeviceOp[]): Promise<void>;
  skew(items: Skew, reportedBySibling: boolean): void;
}

export function syncSession(
  port: SessionPorts, stream: Stream, frames = stream.frames()[Symbol.asyncIterator](),
) {
  const hello = (type: Hello["type"]): Hello =>
    ({ type, v: 1, nodeId: port.self, capabilities: { browse: "knock", features } });
  // until both hellos are seen the session speaks version 1, which carries no sync records anyway.
  let kinds = syncKinds(1);
  let registry = syncMessageKinds(1);
  let version = 1;
  function agree(other: Hello) {
    version = agreedVersion(other) ?? 1;
    kinds = syncKinds(version);
    registry = syncMessageKinds(version);
  }
  // an older sibling refuses a record with a key it does not know, so it gets the edge without label clocks.
  const forSession = (row: SyncRecord): SyncRecord => {
    if (version >= LABEL_CLOCKS_VERSION || row.kind !== "friend_edge") return row;
    const { alias_hlc: _alias, tag_hlc: _tags, ...record } = row.record;
    return { ...row, record };
  };

  async function send(message: Message) {
    if (!await port.allowed()) throw new Error("device sync counterparty is not active");
    await stream.send(encodeMessageWithRegistry({ kind: "core", message }, registry));
  }

  async function read(): Promise<Message> {
    const next = await frames.next();
    if (next.done) throw new Error("device sync stream closed early");
    if (next.value.byteLength > MAX_SYNC_BYTES) throw new Error("device sync frame exceeds 256 KiB");
    if (!await port.allowed()) throw new Error("device sync counterparty is not active");
    const decoded = decodeMessageWithRegistry(next.value, registry);
    if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error("unsupported device sync message");
    return decoded.message.message;
  }

  async function expect<K extends Message["type"]>(type: K): Promise<Extract<Message, { type: K }>> {
    const message = await read();
    if (message.type !== type) throw new Error(`expected ${type}, received ${message.type}`);
    return message as Extract<Message, { type: K }>;
  }

  async function sendSummary(items: readonly SummaryItem[]) {
    await send({ type: "haruspex:sync-ops", v: 1, ops: [...await port.operations()] });
    const chunks = pages(items, MAX_SUMMARY_ITEMS);
    if (chunks.length === 0) chunks.push([]);
    for (const [page, batch] of chunks.entries()) {
      await send({ type: "haruspex:sync-summary", v: 1, identity: port.identity, page, items: batch, more: page < chunks.length - 1 });
    }
  }

  async function readSummary(first: Message): Promise<SummaryItem[]> {
    if (first.type !== "haruspex:sync-ops") throw new Error("device sync expected operations before the summary");
    await port.admitOperations(first.ops);
    const items: SummaryItem[] = [];
    const keys = new Set<string>();
    for (let page = 0; ; page++) {
      const next = await expect("haruspex:sync-summary");
      if (next.identity !== port.identity || next.page !== page || (next.more && next.items.length === 0)) {
        throw new Error("invalid device sync summary page");
      }
      for (const item of next.items) {
        const key = itemKey(item);
        if (keys.has(key)) throw new Error("duplicate device sync summary item");
        keys.add(key);
        items.push(item);
      }
      if (!next.more) return items;
    }
  }

  async function sendRecords(records: readonly SyncRecord[]) {
    const chunks = pages(records.map(forSession), MAX_SYNC_RECORDS);
    if (!chunks.length) chunks.push([]);
    for (const [index, batch] of chunks.entries()) {
      await send({ type: "haruspex:sync-records", v: 1, records: batch, more: index < chunks.length - 1 });
      port.skew((await expect("haruspex:sync-skew")).items, true);
    }
  }

  async function readRecords(first?: Message) {
    let next = first ?? await expect("haruspex:sync-records");
    for (;;) {
      if (next.type !== "haruspex:sync-records") throw new Error("expected a device sync record batch");
      const { skew } = await port.apply(next.records, kinds);
      port.skew(skew, false);
      await send({ type: "haruspex:sync-skew", v: 1, items: skew });
      if (!next.more) return;
      next = await expect("haruspex:sync-records");
    }
  }

  async function snapshot() {
    const records = (await port.list()).filter(({ kind }) => kinds.includes(kind));
    const byKey = new Map(records.map((row) => [itemKey({ kind: row.kind, id: row.record.id }), row]));
    return {
      items: records.map(({ kind, record: { id, hlc } }) => ({ kind, id, hlc })),
      select: (items: readonly SyncItem[]) => items.flatMap((item) => {
        const row = byKey.get(itemKey(item));
        return row ? [row] : [];
      }),
    };
  }

  return {
    async dial(push?: SyncRecord) {
      await send(hello("hello"));
      const answer = await expect("hello-ok");
      if (!offersSync(answer)) return false;
      agree(answer);
      if (push) {
        await sendRecords(kinds.includes(push.kind) ? [push] : []);
        return true;
      }
      const local = await snapshot();
      await sendSummary(local.items);
      const remote = await readSummary(await read());
      const diff = diffSummary(local.items, remote);
      await sendRecords(local.select(diff.send));
      for (const items of pages(diff.want, MAX_SUMMARY_ITEMS)) await send({ type: "haruspex:sync-want", v: 1, items });
      await send({ type: "haruspex:sync-want", v: 1, items: [] });
      await readRecords();
      return true;
    },
    /** answers a dialer whose `hello` has already been read and offers sync. */
    async answer(dialer: Hello) {
      agree(dialer);
      await send(hello("hello-ok"));
      const first = await read();
      if (first.type === "haruspex:sync-records") {
        await readRecords(first);
        return;
      }
      const remote = await readSummary(first);
      const local = await snapshot();
      await sendSummary(local.items);
      await readRecords();
      const offered = diffSummary(local.items, remote).send;
      const available = new Set(offered.map(itemKey));
      const wanted: SyncItem[] = [];
      for (;;) {
        const { items } = await expect("haruspex:sync-want");
        if (!items.length) break;
        for (const item of items) if (available.delete(itemKey(item))) wanted.push(item);
      }
      if (version < LABEL_CLOCKS_VERSION) {
        await sendRecords(local.select(wanted));
        return;
      }
      // a label merge restamps what the dialer sent, so hand those back in the same session.
      const fresh = await snapshot();
      const before = new Set(offered.map(itemKey));
      const merged = diffSummary(fresh.items, remote).send.filter((item) => !before.has(itemKey(item)));
      await sendRecords([...local.select(wanted), ...fresh.select(merged)]);
    },
  };
}
