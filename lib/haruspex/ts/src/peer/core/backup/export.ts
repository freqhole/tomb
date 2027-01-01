// the backup file export: the own signed device history, checked portable, plus one snapshot of
// the person's social data, sealed under the stored maintenance wrap key. the twin of rust's
// `peer/core/backup/export.rs`. the social sources share one transaction except the friends list,
// which the context reads in its own; the device history is fenced by reading it before and after.

import type { BackupMaintenance } from "../../../backup/recovery.js";
import { sealFile } from "../../../backup/file.js";
import { osBackupRng } from "../../../backup/index.js";
import { blake3 } from "@noble/hashes/blake3.js";
import type { DeviceOp, DeviceSet } from "../../../devices/ops.js";
import { deriveDeviceSet } from "../../../devices/replay/index.js";
import { ACCEPTING_KINDS, understoodDeviceOp } from "../../../devices/statement.js";
import { hexEncode } from "../../../identity/foundation/hex.js";
import type { PeerKey } from "../../../identity/index.js";
import { canonicalJson } from "../../../record/canonical.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import { ORDERED_PAGE_MAX, type OrderedCursor } from "../../../social/core/ordered.js";
import { groupRecords } from "../../../social/group/records.js";
import type { BackupExportSummary, BackupReason, BackupScope } from "../../backup.js";
import { CHAT_CONTENT_TYPE } from "../../chat.js";
import { listThreads, pageMessages } from "../chat/records.js";
import { waitingPeople } from "./people.js";
import type { JoinedApp } from "../../joined-apps/schema.js";
import type { CoreContext } from "../context.js";
import { listJoinedApps } from "../joined-apps.js";
import { textLength } from "../../schema.js";
import {
  AVATAR_PREFIXES, FILE_LIMITS, fullPayloadSchema, smallPayloadSchema, tupleCompare, utf8Compare,
  type FileConversation, type FileMessage,
} from "./schema.js";
import { validAvatarData } from "../../../avatar/value.js";

const FENCE_TRIES = 3;
const HEX64 = /^[0-9a-f]{64}$/;

/** a reason carried out of a step as an exception, so the step stops where rust returns `Err`. */
export class Refused extends Error {
  constructor(readonly reason: BackupReason, readonly detail?: string) {
    super(detail ?? reason.code);
  }
}

const notPortable = (detail: string) => new Refused({ code: "failed" }, detail);
const notActive = () => new Refused({ code: "device_not_active" });

/** the own device history and its replay, refused unless this device is active and every op is portable. */
export async function portableHistory(ctx: CoreContext): Promise<{ ops: DeviceOp[]; set: DeviceSet }> {
  const devices = ctx.options.devices;
  if (devices === undefined) throw notActive();
  const { identity } = devices;
  const ops = [...await devices.ops.list(identity)];
  if (ops.length === 0) throw notActive();
  if (ops.length > FILE_LIMITS.ops) throw notPortable("device history too long for a backup file");
  const set = await (devices.derive ?? ((ref, held) => deriveDeviceSet(ref, held, devices.verify)))(identity, ops);
  const signer = ctx.options.signer.key;
  if (set.retired || !set.devices.some(({ key, status }) => key === signer && status === "active")) throw notActive();
  if (set.rejected.length > 0 || set.degraded.length > 0) {
    throw notPortable("device history has rejected or degraded operations");
  }
  let genesis = 0;
  for (const { id, statement, accepted } of ops) {
    const { deps } = statement;
    if (statement.identity !== identity || !understoodDeviceOp(statement) || statement.rules !== undefined || !HEX64.test(id) ||
        deps.length > FILE_LIMITS.deps || !deps.every((dep, at) => HEX64.test(dep) && (at === 0 || deps[at - 1] < dep)) ||
        (accepted !== undefined) !== ACCEPTING_KINDS.includes(statement.kind)) {
      throw notPortable("device history is not portable");
    }
    if (statement.kind === "genesis") {
      genesis++;
      if (statement.at !== 0 || statement.key !== identity) throw notPortable("device history is not portable");
    }
  }
  ops.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  if (genesis !== 1 || ops.some((op, at) => at > 0 && ops[at - 1].id === op.id)) throw notPortable("device history is not portable");
  return { ops, set };
}

const byKey = <T>(key: (item: T) => string | readonly string[]) => (left: T, right: T) => {
  const [a, b] = [key(left), key(right)];
  return tupleCompare(typeof a === "string" ? [a] : a, typeof b === "string" ? [b] : b);
};

function unique<T>(items: T[], key: (item: T) => string | readonly string[], what: string): T[] {
  items.sort(byKey(key));
  if (items.some((item, at) => at > 0 && byKey(key)(items[at - 1], item) === 0)) throw notPortable(`two ${what} with one key`);
  return items;
}

function bounded<T>(items: T[], most: number, what: string): T[] {
  if (items.length > most) throw notPortable(`too many ${what} for a backup file`);
  return items;
}

async function friends(ctx: CoreContext, waiting: readonly PeerKey[]) {
  const { edges } = await ctx.read();
  const live = edges
    .filter((edge) => edge.deleted_at == null && (edge.status === "accepted" || edge.status === "allowed") &&
      edge.peer_key != null && edge.peer_key !== ctx.key)
    .map((edge) => ({ peer: edge.peer_key as PeerKey, status: edge.status as "accepted" | "allowed" }));
  // unresolved waiting rows ride along with the live ones, so a later file keeps them.
  const held = new Set(live.map(({ peer }) => peer));
  for (const peer of waiting) {
    if (peer !== ctx.key && !held.has(peer)) live.push({ peer, status: "accepted" });
  }
  return bounded(unique(live, ({ peer }) => peer, "live edges"), FILE_LIMITS.friends, "friends");
}

async function apps(tx: SocialTransaction, waiting: readonly JoinedApp[]) {
  const chars = (text: string) => textLength(text) >= 1 && textLength(text) <= 256;
  const joined = await listJoinedApps(tx);
  const held = new Set(joined.map(({ authority, app }) => JSON.stringify([authority, app])));
  const list = [...joined, ...waiting.filter(({ authority, app }) => !held.has(JSON.stringify([authority, app])))]
    .map(({ authority, app, joined_at, title }) => {
      if (!chars(app) || (title !== undefined && !chars(title))) throw notPortable("joined app is not portable");
      return { authority, app, joined_at, ...(title !== undefined && { title }) };
    });
  return bounded(unique(list, ({ authority, app }) => [authority, app], "joined apps"), FILE_LIMITS.apps, "joined apps");
}

async function groups(ctx: CoreContext, tx: SocialTransaction) {
  const { owned, memberOf } = await groupRecords(tx, ctx.clock.now());
  const card = ({ avatar: _, ...rest }: (typeof owned)[number]["body"]["card"]) => rest;
  const list = [
    ...owned.map(({ body }) => {
      const members = [...body.members].sort(utf8Compare);
      if (new Set(members).size !== members.length) throw notPortable("group roster repeats a member");
      return { id: body.groupId, owner: ctx.key, relationship: "owned" as const, card: card(body.card), members };
    }),
    ...memberOf.map(({ body }) => {
      if (body.owner === ctx.key) throw notPortable("joined group names this identity as owner");
      return { id: body.groupId, owner: body.owner as PeerKey, relationship: "joined" as const, card: card(body.card) };
    }),
  ];
  if (list.some(({ id }) => textLength(id) < 1 || textLength(id) > 128)) throw notPortable("group is not portable");
  return bounded(unique(list, ({ owner, id }) => [owner, id], "groups"), FILE_LIMITS.groups, "groups");
}

/** every stored message of `thread`, oldest first, as the file keeps it; each takes one from `budget`. */
async function messages(tx: SocialTransaction, thread: string, budget: { left: number }): Promise<FileMessage[]> {
  const out: FileMessage[] = [];
  let before: OrderedCursor | undefined;
  for (;;) {
    const page = await pageMessages(tx, thread, { before, limit: ORDERED_PAGE_MAX });
    for (const message of page) {
      if (--budget.left < 0) throw notPortable("too many chat messages for a backup file");
      if (message.contentType !== CHAT_CONTENT_TYPE) continue;
      const { id, threadId, author, sentAt, text, reply, reactions, edited, deleted } = message;
      const kept = (reactions ?? [])
        .map(({ key, by }) => ({ key, by: [...new Set(by)].sort(utf8Compare) }))
        .filter(({ by }) => by.length > 0)
        .sort(byKey(({ key }) => key));
      out.push({
        id, threadId, author, sentAt, text, contentType: CHAT_CONTENT_TYPE,
        ...(deleted ? { deleted } : {
          ...(reply && { reply: { to: reply.to } }),
          ...(kept.length > 0 && { reactions: kept }),
          ...(edited && { edited }),
        }),
      });
    }
    if (page.length < ORDERED_PAGE_MAX) break;
    const last = page[page.length - 1];
    before = { at: last.sentAt, id: last.id };
  }
  return out.reverse().sort((left, right) => left.sentAt - right.sentAt || utf8Compare(left.id, right.id));
}

async function chat(ctx: CoreContext, tx: SocialTransaction): Promise<{ chat: FileConversation[]; messages: number }> {
  const threads = unique((await listThreads(tx, ctx.key)).map(({ body }) => body), ({ threadId }) => threadId, "chat threads");
  bounded(threads, FILE_LIMITS.threads, "chat threads");
  const budget = { left: FILE_LIMITS.messages };
  const out: FileConversation[] = [];
  for (const thread of threads) {
    if (!thread.members.includes(ctx.key) || new Set(thread.members).size !== thread.members.length) {
      throw notPortable("chat thread roster is not portable");
    }
    out.push({
      thread: { threadId: thread.threadId, members: [...thread.members] as PeerKey[], createdAt: thread.createdAt },
      messages: await messages(tx, thread.threadId, budget),
    });
  }
  return { chat: out, messages: FILE_LIMITS.messages - budget.left };
}

/** the social part of the payload: everything but the device history and the time. */
async function snapshot(ctx: CoreContext, scope: BackupScope) {
  const summary = { friends: 0, apps: 0, groups: 0, threads: 0, messages: 0 };
  const waiting = await waitingPeople(ctx.store);
  const saved = await friends(ctx, waiting.friends);
  summary.friends = saved.length;
  const tx = await ctx.store.begin();
  try {
    const joined = await apps(tx, waiting.apps);
    summary.apps = joined.length;
    if (scope === "small") return { summary, rest: { friends: saved, apps: joined } };
    const owned = await groups(ctx, tx);
    const history = await chat(ctx, tx);
    Object.assign(summary, { groups: owned.length, threads: history.chat.length, messages: history.messages });
    return { summary, rest: { friends: saved, apps: joined, groups: owned, chat: history.chat } };
  } finally {
    await tx.rollback();
  }
}

/** the own profile with its picture from the avatar store; a picture not held or not portable saves `null`. */
async function profile(ctx: CoreContext): Promise<{ value: unknown; avatar: BackupExportSummary["avatar"] }> {
  const { name, bio, avatar: hash, accent } = ctx.profile;
  let avatar: { hash: string; data: string } | null = null;
  let status: BackupExportSummary["avatar"] = "none";
  if (hash) {
    const data = await ctx.options.avatarStore?.get(hash);
    const portable = data !== undefined && validAvatarData(hash, data) && hash === hash.toLowerCase() &&
      AVATAR_PREFIXES.some((prefix) => data.startsWith(prefix));
    avatar = portable ? { hash, data } : null;
    status = portable ? "included" : "missing";
  }
  return { value: { name, bio: bio ? bio : null, accent: accent ?? null, avatar }, avatar: status };
}

/** the stored user-valued preferences the file carries; a value outside the file's range is left out. */
function settings(ctx: CoreContext) {
  const { presence, requests, knocks } = ctx.chosen;
  return {
    ...(presence !== undefined && { presence }),
    ...(requests !== undefined && { requests }),
    ...(knocks === "friends" || knocks === "off" ? { knocks } : {}),
  };
}

/** private device names and icons for keys in the history. */
async function deviceNames(ctx: CoreContext, ops: readonly DeviceOp[]) {
  const keys = new Set(ops.map(({ statement }) => statement.key));
  const appearances = await ctx.syncStore.appearances();
  return Object.entries(appearances)
    .filter(([key, { label, icon }]) => keys.has(key as PeerKey) && (label !== undefined || icon !== undefined))
    .map(([key, { label, icon }]) => ({ key: key as PeerKey, ...(label !== undefined && { label }), ...(icon !== undefined && { icon }) }))
    .sort(byKey(({ key }) => key));
}

const opIds = (ops: readonly DeviceOp[]) => ops.map(({ id }) => id).join(",");

/**
 * builds and seals one backup file under `maintenance`, whose backup key must be armed in the
 * history. refuses with `device_not_active` unless this device is active in a proven, non-retired
 * identity, and with `snapshot_changed` if the history kept moving while the file was read.
 */
export async function exportBackupFile(
  ctx: CoreContext, scope: BackupScope, maintenance: BackupMaintenance, relayHubs: readonly PeerKey[],
): Promise<{ bytes: Uint8Array<ArrayBuffer>; summary: BackupExportSummary; contentDigest: string }> {
  for (let attempt = 0; attempt < FENCE_TRIES; attempt++) {
    const { ops, set } = await portableHistory(ctx);
    const backup = set.backup?.find(({ key }) => key === maintenance.backup_key.key);
    if (backup?.status !== "armed") throw notPortable("the backup key is not armed; make a new recovery code");
    const { summary, rest } = await snapshot(ctx, scope);
    const { value, avatar } = await profile(ctx);
    const names = await deviceNames(ctx, ops);
    if (opIds((await portableHistory(ctx)).ops) !== opIds(ops)) continue;
    const payload = {
      identity: set.identity, created_at: ctx.clock.now(), device_ops: ops, backup_key: maintenance.backup_key,
      relay_hubs: [...new Set(relayHubs)].sort(utf8Compare), device_names: names, profile: value, settings: settings(ctx),
      ...rest,
    };
    const checked = (scope === "full" ? fullPayloadSchema : smallPayloadSchema).safeParse(JSON.parse(JSON.stringify(payload)));
    if (!checked.success) throw notPortable(`backup payload is not portable: ${checked.error.issues[0]?.path.join(".")}`);
    const bytes = await sealFile(checked.data, scope, Uint8Array.from(maintenance.wrap_key), osBackupRng);
    const { created_at: _, ...content } = checked.data;
    const contentDigest = hexEncode(blake3(canonicalJson(content)));
    return { bytes, summary: { deviceOps: ops.length, ...summary, avatar }, contentDigest };
  }
  throw new Refused({ code: "snapshot_changed" });
}
