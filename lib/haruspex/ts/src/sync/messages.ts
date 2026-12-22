import { z } from "zod";
import { DeviceOpWireSchema, MAX_LINK_OPS } from "../devices/link/messages.js";
import { peerKeyText } from "../devices/link/offer.js";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { MAX_CLOCK_SKEW_MS, parseHlc } from "./hlc.js";
import { SYNC_KINDS } from "./merge.js";

export const DEVICE_SYNC_FEATURE = "device-sync";
export const MAX_SUMMARY_ITEMS = 500;
export const MAX_SYNC_RECORDS = 200;
export const MAX_SYNC_BYTES = 256 * 1024;

const item = z.object({ kind: z.enum(SYNC_KINDS), id: z.string().min(1).max(256) });
const summaryItem = item.extend({ hlc: z.string().refine((text) => text === "" || parseHlc(text) !== undefined) });
export type SyncItem = z.output<typeof item>;
export type SummaryItem = z.output<typeof summaryItem>;

const message = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), v: z.literal(1).default(1), ...shape });

export function syncByteLength(value: unknown): number {
  try {
    return utf8.encode(JSON.stringify(value)).length;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // a malformed record can be deeply nested without exceeding the frame's byte limit.
    let bytes = 0;
    const pending: unknown[] = [value];
    while (pending.length && bytes <= MAX_SYNC_BYTES) {
      const next = pending.pop();
      if (Array.isArray(next)) {
        bytes += 2 + Math.max(0, next.length - 1);
        for (const child of next) pending.push(child ?? null);
      } else if (next !== null && typeof next === "object") {
        const entries = Object.entries(next).filter(([, child]) => child !== undefined);
        bytes += 2 + Math.max(0, entries.length - 1);
        for (const [key, child] of entries) {
          bytes += utf8.encode(JSON.stringify(key)).length + 1;
          pending.push(child);
        }
      } else bytes += utf8.encode(JSON.stringify(next)).length;
    }
    return bytes;
  }
}

const utf8 = new TextEncoder();

const Summary = message("haruspex:sync-summary", {
  identity: peerKeyText, items: z.array(summaryItem).max(MAX_SUMMARY_ITEMS),
  more: z.boolean().optional(), page: z.int().nonnegative(),
});
const Want = message("haruspex:sync-want", { items: z.array(item).max(MAX_SUMMARY_ITEMS) });
const Records = message("haruspex:sync-records", {
  records: z.array(z.unknown()).max(MAX_SYNC_RECORDS), more: z.boolean().optional(),
}).refine((value) => syncByteLength(value) <= MAX_SYNC_BYTES, { message: "sync record batch exceeds 256 KiB" });
const Ops = message("haruspex:sync-ops", { ops: z.array(DeviceOpWireSchema).max(MAX_LINK_OPS) })
  .refine((value) => syncByteLength(value) <= MAX_SYNC_BYTES, { message: "sync operations exceed 256 KiB" });
const Skew = message("haruspex:sync-skew", {
  items: z.array(item.extend({ ahead: z.int().min(MAX_CLOCK_SKEW_MS + 1) })).max(MAX_SYNC_RECORDS),
});

export type SyncMessage = z.output<typeof Summary | typeof Want | typeof Records | typeof Ops | typeof Skew>;

function entry<M extends SyncMessage>(ty: M["type"], request: boolean, schema: z.ZodType<M, unknown>): KindEntry<SyncMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: 1, decode: parse, encode: parse };
}

export const SYNC_MESSAGE_KINDS: readonly KindEntry<SyncMessage>[] = reserveHaruspexKinds([
  entry("haruspex:sync-summary", false, Summary),
  entry("haruspex:sync-want", true, Want),
  entry("haruspex:sync-records", false, Records),
  entry("haruspex:sync-ops", false, Ops),
  entry("haruspex:sync-skew", false, Skew),
]);
