import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { encodeHlc, parseHlc, receive, tick, type Hlc } from "./hlc.js";
import { mergeRecord, type SyncRecord } from "./merge.js";
import { decodeWithRegistry, encodeWithRegistry } from "../protocol/codec.js";
import { MAX_SYNC_BYTES, SYNC_MESSAGE_KINDS, syncByteLength, type SummaryItem, type SyncItem } from "./messages.js";
import { diffSummary } from "./summary.js";
import { decideNotices, retainNotices, type SyncNotice } from "./notices.js";

function read(path: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../rust/fixtures/devices/sync/${path}.json`, import.meta.url), "utf8"));
}

interface TickRow { local: Hlc; now: number; result: Hlc }
const hlc = read("hlc") as {
  tick: TickRow[];
  receive: (TickRow & { remote: Hlc })[];
  ordered: string[];
};

it.each(hlc.tick)("ticks at $now", ({ local, now, result }) => expect(tick(local, now)).toEqual(result));
it.each(hlc.receive)("receives at $now", ({ local, remote, now, result }) =>
  expect(receive(local, remote, now)).toEqual(result));
it("preserves wall, counter and origin order in text", () => {
  expect([...hlc.ordered].reverse().sort()).toEqual(hlc.ordered);
  for (const text of hlc.ordered) expect(encodeHlc(parseHlc(text)!)).toBe(text);
});

const merge = read("merge") as {
  name: string; now: number; local?: SyncRecord; remote: SyncRecord;
  action: string; changes?: Record<string, unknown>; ahead?: number; notices?: SyncNotice[];
}[];

it.each(merge)("$name", ({ now, local, remote, action, changes, ahead, notices }) => {
  const result = mergeRecord(local, remote, now);
  expect(result.action).toBe(action);
  if (changes) expect(result).toMatchObject({ record: { record: changes } });
  if (ahead) expect(result).toMatchObject({ ahead });
  if (notices && "record" in result) expect(decideNotices(local, result.record, now)).toEqual(notices);
});

const wire = read("wire") as {
  valid: { type: string }[]; invalid: { type: string }[]; future: { type: string }[];
  diff: { local: SummaryItem[]; remote: SummaryItem[]; send: SyncItem[]; want: SyncItem[] };
};

it.each(wire.valid)("round trips $type", (message) => {
  const decoded = decodeWithRegistry(message, SYNC_MESSAGE_KINDS);
  if (decoded.kind !== "message") throw new Error("expected a sync message");
  expect(encodeWithRegistry(decoded.message, SYNC_MESSAGE_KINDS)).toEqual(message);
});
it.each(wire.invalid)("rejects an invalid $type", (message) => {
  expect(() => decodeWithRegistry(message, SYNC_MESSAGE_KINDS)).toThrow();
});
it.each(wire.future)("handles a newer $type", (message) => {
  expect(decodeWithRegistry(message, SYNC_MESSAGE_KINDS)).toMatchObject({ kind: "unsupported" });
});
it("diffs missing, older and per-field records", () => {
  const { local, remote, send, want } = wire.diff;
  expect(diffSummary(local, remote)).toEqual({ send, want });
});

it("enforces capacity in records and UTF-8 bytes independently", () => {
  const decode = (records: unknown[]) => decodeWithRegistry({ type: "haruspex:sync-records", v: 1, records }, SYNC_MESSAGE_KINDS);
  expect(decode(Array.from({ length: 200 }, () => null)).kind).toBe("message");
  expect(() => decode(Array.from({ length: 201 }, () => null))).toThrow();
  const overhead = syncByteLength({ type: "haruspex:sync-records", v: 1, records: [""] });
  const value = "\u00e9".repeat(Math.floor((MAX_SYNC_BYTES - overhead) / 2));
  const exact = value + "x".repeat((MAX_SYNC_BYTES - overhead) % 2);
  expect(decode([exact]).kind).toBe("message");
  expect(() => decode([`${exact}x`])).toThrow();
  let deep: unknown = null;
  for (let i = 0; i < 12_000; i++) deep = [deep];
  expect(decode([deep, null]).kind).toBe("message");
});

it("retains the 50 newest notices and expires them after 30 days", () => {
  const [notice] = merge.find((row) => row.notices)?.notices ?? [];
  if (!notice) throw new Error("missing notice fixture");
  const now = 31 * 86_400_000;
  const notices = Array.from({ length: 52 }, (_, i) => ({ ...notice, id: String(i), at: now - i }));
  expect(retainNotices([...notices, { ...notice, at: now - 30 * 86_400_000 }], now)).toEqual(notices.slice(0, 50));
  expect(retainNotices([{ ...notice, at: now - 30 * 86_400_000 }], now)).toEqual([]);
});
