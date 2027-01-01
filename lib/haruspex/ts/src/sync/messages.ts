import type { z } from "zod";
import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import type { KindEntry } from "../protocol/messages.js";
import { reserveHaruspexKinds } from "../protocol/registry.js";
import { SYNC_KINDS, type SyncKind } from "./merge.js";
import { syncMessageSchemas as messages, type itemOf, type summaryItemOf } from "./schema.js";

export { MAX_SUMMARY_ITEMS, MAX_SYNC_BYTES, MAX_SYNC_RECORDS, syncByteLength } from "./schema.js";

export const DEVICE_SYNC_FEATURE = "device-sync";
/**
 * version 2 adds `device_activity`; a session at version 1 neither sends nor accepts it. version 3 adds
 * the friend edge's label clocks (`alias_hlc`, `tag_hlc`); a session below 3 sends the edge without them.
 * version 4 adds `chat_read`; a session below 4 neither sends nor accepts it.
 * version 5 adds `ignored_identity` under the same rule.
 * version 6 adds `inbox_entry_state` under the same rule.
 * version 7 adds `chat_mute` under the same rule.
 * version 8 adds `peer_joined_app` and `device_appearance` under the same rule.
 * version 9 adds `chat_clear`, so a removal's deleted conversation follows, under the same rule.
 * version 10 adds `peer_group_membership` and `peer_group`, so invite answers and owned groups follow, under the same rule.
 * version 11 adds the private sibling-only backup maintenance record, under the same rule.
 */
export const DEVICE_SYNC_VERSION = 11;
const CHAT_CLEAR_VERSION = 9;
const JOINED_APP_VERSION = 8;
const IGNORED_IDENTITY_VERSION = 5;
/** the first version whose friend edges carry label clocks. */
export const LABEL_CLOCKS_VERSION = 3;
/** the first version that syncs chat read markers. */
export const CHAT_READ_VERSION = 4;

const V10_KINDS = SYNC_KINDS.filter((kind) => kind !== "backup_maintenance");
const V9_KINDS = V10_KINDS.filter((kind) => kind !== "peer_group_membership" && kind !== "peer_group");
const V8_KINDS = V9_KINDS.filter((kind) => kind !== "chat_clear");
const V7_KINDS = V8_KINDS.filter((kind) => kind !== JOINED_APP_KIND && kind !== "device_appearance");
const V6_KINDS = V7_KINDS.filter((kind) => kind !== "chat_mute");
const V5_KINDS = V6_KINDS.filter((kind) => kind !== "inbox_entry_state");
const V4_KINDS = V5_KINDS.filter((kind) => kind !== "ignored_identity");
const V2_KINDS = V4_KINDS.filter((kind) => kind !== "chat_read");
const V1_KINDS = V2_KINDS.filter((kind) => kind !== "device_activity");
export const syncKinds = (version: number): readonly SyncKind[] =>
  version >= DEVICE_SYNC_VERSION ? SYNC_KINDS : version >= 10 ? V10_KINDS : version >= CHAT_CLEAR_VERSION ? V9_KINDS : version >= JOINED_APP_VERSION ? V8_KINDS : version >= 7 ? V7_KINDS : version >= 6 ? V6_KINDS : version >= IGNORED_IDENTITY_VERSION ? V5_KINDS :
    version >= CHAT_READ_VERSION ? V4_KINDS : version >= 2 ? V2_KINDS : V1_KINDS;

export type SyncItem = z.output<ReturnType<typeof itemOf>>;
export type SummaryItem = z.output<ReturnType<typeof summaryItemOf>>;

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
const SYNC_MESSAGE_KINDS_V6 = registry(syncKinds(6));
const SYNC_MESSAGE_KINDS_V7 = registry(syncKinds(7));
const SYNC_MESSAGE_KINDS_V8 = registry(syncKinds(JOINED_APP_VERSION));
const SYNC_MESSAGE_KINDS_V9 = registry(syncKinds(CHAT_CLEAR_VERSION));
const SYNC_MESSAGE_KINDS_V10 = registry(syncKinds(10));
const SYNC_MESSAGE_KINDS_V11 = registry(syncKinds(DEVICE_SYNC_VERSION));
export const syncMessageKinds = (version: number) =>
  version >= DEVICE_SYNC_VERSION ? SYNC_MESSAGE_KINDS_V11 : version >= 10 ? SYNC_MESSAGE_KINDS_V10 : version >= CHAT_CLEAR_VERSION ? SYNC_MESSAGE_KINDS_V9 :
    version >= JOINED_APP_VERSION ? SYNC_MESSAGE_KINDS_V8 : version >= 7 ? SYNC_MESSAGE_KINDS_V7 :
    version >= 6 ? SYNC_MESSAGE_KINDS_V6 : version >= IGNORED_IDENTITY_VERSION ? SYNC_MESSAGE_KINDS_V5 :
    version >= CHAT_READ_VERSION ? SYNC_MESSAGE_KINDS_V4 : version >= 2 ? SYNC_MESSAGE_KINDS_V2 : SYNC_MESSAGE_KINDS;
