import { z } from "zod";
import { MAX_LINK_OPS } from "../devices/link/messages.js";
import { DeviceOpWireSchema, peerKeyText } from "../devices/wire.js";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { MAX_CLOCK_SKEW_MS, parseHlc } from "./hlc.js";
import { SYNC_KINDS, type SyncKind } from "./merge.js";

export const DEVICE_SYNC_FEATURE = "device-sync";
/**
 * version 2 adds `device_activity`; a session at version 1 neither sends nor accepts it. version 3 adds
 * the friend edge's label clocks (`alias_hlc`, `tag_hlc`); a session below 3 sends the edge without them.
 * version 4 adds `chat_read`; a session below 4 neither sends nor accepts it.
 * version 5 adds `ignored_identity` under the same rule.
 * version 6 adds `inbox_entry_state` under the same rule.
 * version 7 adds `chat_mute` under the same rule.
 */
export const DEVICE_SYNC_VERSION = 7;
const IGNORED_IDENTITY_VERSION = 5;
/** the first version whose friend edges carry label clocks. */
export const LABEL_CLOCKS_VERSION = 3;
/** the first version that syncs chat read markers. */
export const CHAT_READ_VERSION = 4;
export const MAX_SUMMARY_ITEMS = 500;
export const MAX_SYNC_RECORDS = 200;
export const MAX_SYNC_BYTES = 256 * 1024;

const V6_KINDS = SYNC_KINDS.filter((kind) => kind !== "chat_mute");
const V5_KINDS = V6_KINDS.filter((kind) => kind !== "inbox_entry_state");
const V4_KINDS = V5_KINDS.filter((kind) => kind !== "ignored_identity");
const V2_KINDS = V4_KINDS.filter((kind) => kind !== "chat_read");
const V1_KINDS = V2_KINDS.filter((kind) => kind !== "device_activity");
export const syncKinds = (version: number): readonly SyncKind[] =>
  version >= DEVICE_SYNC_VERSION ? SYNC_KINDS : version >= 6 ? V6_KINDS : version >= IGNORED_IDENTITY_VERSION ? V5_KINDS :
    version >= CHAT_READ_VERSION ? V4_KINDS : version >= 2 ? V2_KINDS : V1_KINDS;

const itemOf = (kinds: readonly SyncKind[]) =>
  z.object({ kind: z.enum(SYNC_KINDS).refine((kind) => kinds.includes(kind)), id: z.string().min(1).max(256) });
const summaryItemOf = (kinds: readonly SyncKind[]) =>
  itemOf(kinds).extend({ hlc: z.string().refine((text) => text === "" || parseHlc(text) !== undefined) });
export type SyncItem = z.output<ReturnType<typeof itemOf>>;
export type SummaryItem = z.output<ReturnType<typeof summaryItemOf>>;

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

function messages(kinds: readonly SyncKind[]) {
  const item = itemOf(kinds);
  const Summary = message("haruspex:sync-summary", {
    identity: peerKeyText, items: z.array(summaryItemOf(kinds)).max(MAX_SUMMARY_ITEMS),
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
  return { Summary, Want, Records, Ops, Skew };
}

type Schemas = ReturnType<typeof messages>;
export type SyncMessage = z.output<Schemas[keyof Schemas]>;

function entry<M extends SyncMessage>(ty: M["type"], request: boolean, schema: z.ZodType<M, unknown>): KindEntry<SyncMessage> {
  const parse = (value: unknown) => schema.parse(value);
  return { ty, request, max_v: 1, decode: parse, encode: parse };
}

function registry(kinds: readonly SyncKind[]): readonly KindEntry<SyncMessage>[] {
  const { Summary, Want, Records, Ops, Skew } = messages(kinds);
  return reserveHaruspexKinds([
    entry("haruspex:sync-summary", false, Summary),
    entry("haruspex:sync-want", true, Want),
    entry("haruspex:sync-records", false, Records),
    entry("haruspex:sync-ops", false, Ops),
    entry("haruspex:sync-skew", false, Skew),
  ]);
}

/** the version 1 messages, the form the shared wire fixtures describe. */
export const SYNC_MESSAGE_KINDS = registry(syncKinds(1));
const SYNC_MESSAGE_KINDS_V2 = registry(syncKinds(2));
const SYNC_MESSAGE_KINDS_V4 = registry(syncKinds(CHAT_READ_VERSION));
const SYNC_MESSAGE_KINDS_V5 = registry(syncKinds(IGNORED_IDENTITY_VERSION));
const SYNC_MESSAGE_KINDS_V6 = registry(syncKinds(DEVICE_SYNC_VERSION));
export const syncMessageKinds = (version: number) =>
  version >= DEVICE_SYNC_VERSION ? SYNC_MESSAGE_KINDS_V6 : version >= IGNORED_IDENTITY_VERSION ? SYNC_MESSAGE_KINDS_V5 :
    version >= CHAT_READ_VERSION ? SYNC_MESSAGE_KINDS_V4 : version >= 2 ? SYNC_MESSAGE_KINDS_V2 : SYNC_MESSAGE_KINDS;
