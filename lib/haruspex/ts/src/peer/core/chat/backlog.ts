// bounded local storage for authenticated content that cannot yet be applied.

import { z } from "zod";
import type { PeerKey } from "../../../identity/index.js";
import { peerKeyText } from "../../../devices/schema.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { OpaqueSocialRecord, SocialTransaction } from "../../../social/core/contracts.js";
import { SOCIAL_LIMIT_BOUNDS } from "../../../social/core/limits.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext } from "../context.js";
import { edit, remove, type ChatHistoryEntry } from "./apply.js";
import { encode, parse, type ChatContent, type Reply } from "./content.js";
import {
  applyReaction, clearMarks, corrupt, findRecord, putMessage, putRecord, rememberQuote, replaceMessage, resolveReplies,
} from "./records.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CHAT_WAITING_PER_TARGET = 32;
export const CHAT_WAITING_PER_SENDER = 256;
export const CHAT_WAITING_TOTAL = 4096;
export const CHAT_WAITING_MS = 60 * DAY_MS;
export const CHAT_UNKNOWN_TOTAL = 512;
export const CHAT_UNKNOWN_BYTES = 1024 * 1024;
export const CHAT_UNKNOWN_MS = 30 * DAY_MS;
const WAITING = "chat_waiting";
const UNKNOWN = "chat_unknown";

const scopeBody = z.strictObject({ sender: peerKeyText, peer: peerKeyText, conversation: z.string() });
export interface Scope { readonly sender: PeerKey; readonly peer: PeerKey; readonly conversation: string }

const unknownBody = z.strictObject({
  scope: scopeBody, id: z.string(), body: z.string(), bytes: z.int().nonnegative(), version: z.string(),
});
export interface Unknown {
  readonly scope: Scope;
  readonly id: string;
  /** the content as base64url. */
  readonly body: string;
  readonly bytes: number;
  /** the reader that last found the content unknown. */
  readonly version: string;
}

const decoder = new TextDecoder();
const waitingBody = z.strictObject({
  scope: scopeBody, id: z.string(), target: z.string(),
  content: z.string().transform((text, check) => {
    const parsed = parse(new TextEncoder().encode(text), SOCIAL_LIMIT_BOUNDS.chatText.max);
    if (parsed.type === "known") return parsed.content;
    check.addIssue({ code: "custom", message: "invalid waiting chat content" });
    return z.NEVER;
  }),
});
export interface Waiting { readonly scope: Scope; readonly id: string; readonly target: string; readonly content: ChatContent }

type Kept<T> = { row: OpaqueSocialRecord; body: T };
type Schema<T> = z.ZodType<T, unknown>;

const sameScope = (a: Scope, b: Scope) => a.sender === b.sender && a.peer === b.peer && a.conversation === b.conversation;
const bumped = (row: OpaqueSocialRecord): OpaqueSocialRecord => ({ ...row, revision: row.revision + 1 });

async function load<T>(tx: SocialTransaction, kind: string, schema: Schema<T>, ttl: number, now: number) {
  const live: Kept<T>[] = [];
  const free: OpaqueSocialRecord[] = [];
  let evicted = 0;
  const rows = [...await tx.listOpaque(kind, DEFAULT_RECORD_LIMITS)]
    .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const row of rows) {
    if (row.version !== 1) throw corrupt(row.id, "unsupported chat backlog version");
    if (row.deletedAt !== null) free.push(row);
    else if (now - row.updatedAt >= ttl) {
      await clear(tx, row, now);
      free.push(bumped(row));
      evicted += 1;
    } else {
      const body = schema.safeParse(row.value);
      if (!body.success) throw corrupt(row.id, "invalid chat backlog record");
      live.push({ row, body: body.data });
    }
  }
  return { live, free, evicted };
}

export async function clear(tx: SocialTransaction, row: OpaqueSocialRecord, at: number): Promise<void> {
  await putRecord(tx, row.recordKind, row.id, null, row, at, true);
}

// the opaque store has no physical delete. reuse slots so tombstones cannot grow without bound;
// the logical keys are (conversation, content id) and, for waiting, (conversation, target id).
async function save(tx: SocialTransaction, kind: string, slots: number, value: Record<string, unknown>,
  slot: OpaqueSocialRecord | undefined, now: number): Promise<void> {
  const id = slot?.id ?? slots.toString(16).padStart(4, "0");
  await putRecord(tx, kind, id, value as never, slot, now);
}

export async function keepUnknown(tx: SocialTransaction, item: Unknown, now: number): Promise<number> {
  const { live, free, evicted: expired } = await load(tx, UNKNOWN, unknownBody, CHAT_UNKNOWN_MS, now);
  let evicted = expired;
  if (live.some(({ body }) => body.id === item.id && sameScope(body.scope, item.scope))) return evicted;
  const slots = live.length + free.length;
  let count = live.length + 1;
  let bytes = live.reduce((sum, { body }) => sum + body.bytes, item.bytes);
  for (const { row, body } of live) {
    if (count <= CHAT_UNKNOWN_TOTAL && bytes <= CHAT_UNKNOWN_BYTES) break;
    await clear(tx, row, now);
    free.push(bumped(row));
    count -= 1;
    bytes -= body.bytes;
    evicted += 1;
  }
  await save(tx, UNKNOWN, slots, { ...item }, free.at(-1), now);
  return evicted;
}

export async function keepWaiting(tx: SocialTransaction, item: Waiting, now: number): Promise<number> {
  const { live, free, evicted: expired } = await load(tx, WAITING, waitingBody, CHAT_WAITING_MS, now);
  let evicted = expired;
  if (live.some(({ body }) => body.id === item.id && sameScope(body.scope, item.scope))) return evicted;
  const slots = live.length + free.length;
  const sameThread = (prior: Waiting) => prior.scope.conversation === item.scope.conversation;
  const sameSender = (prior: Waiting) => sameThread(prior) && prior.scope.sender === item.scope.sender;
  let slot: OpaqueSocialRecord | undefined;
  const evictions: OpaqueSocialRecord[] = [];
  if (item.content.kind === "read") {
    const prior = live.find(({ body }) => sameSender(body) && body.content.kind === "read");
    if (prior) {
      const { at, nonce } = prior.body.content;
      if (at > item.content.at || (at === item.content.at && nonce >= item.content.nonce)) return evicted;
      slot = prior.row;
    }
  }
  const limits: [number, (prior: Waiting) => boolean][] = [
    [CHAT_WAITING_PER_TARGET, (prior) => prior.target === item.target],
    [CHAT_WAITING_PER_SENDER, sameSender],
    [CHAT_WAITING_TOTAL, () => true],
  ];
  for (const [limit, predicate] of limits) {
    const matching = live.filter(({ row, body }) => row !== slot && !evictions.includes(row) && predicate(body));
    if (matching.length > 0 && matching.length >= limit) evictions.push(matching[0].row);
  }
  if (!slot) {
    slot = evictions.pop();
    if (slot) evicted += 1;
  }
  for (const row of evictions) {
    await clear(tx, row, now);
    evicted += 1;
  }
  const value = { scope: item.scope, id: item.id, target: item.target, content: decoder.decode(encode(item.content)) };
  await save(tx, WAITING, slots, value, slot ?? free.at(-1), now);
  return evicted;
}

export async function discardTarget(tx: SocialTransaction, thread: string, target: string, now: number): Promise<void> {
  const { live } = await load(tx, WAITING, waitingBody, CHAT_WAITING_MS, now);
  for (const { row, body } of live) {
    if (body.scope.conversation === thread && body.target === target) await clear(tx, row, now);
  }
}

export async function applyMutation(tx: SocialTransaction, record: ChatHistoryEntry, sender: PeerKey,
  content: ChatContent, now: number): Promise<boolean> {
  const { threadId: thread, id, deleted } = record.message;
  switch (content.kind) {
    case "react": return !deleted && applyReaction(tx, thread, id, sender, content, now);
    case "edit": return edit(record, sender, content);
    case "delete": {
      if (!remove(record, sender, content)) return false;
      await clearMarks(tx, id, now);
      await discardTarget(tx, thread, id, now);
      return true;
    }
    default: return false;
  }
}

export async function applyTarget(tx: SocialTransaction, item: Waiting, now: number): Promise<"waiting" | "changed" | "unchanged"> {
  const { scope, target, content } = item;
  const record = content.kind !== "read" && await findRecord(tx, scope.conversation, target);
  if (!record) {
    await keepWaiting(tx, item, now);
    return "waiting";
  }
  if (!await applyMutation(tx, record, scope.sender, content, now)) return "unchanged";
  if (content.kind !== "react" && !await replaceMessage(tx, record)) {
    throw new Error("chat message disappeared during mutation");
  }
  return "changed";
}

/** reduce waiting mutations before the first write, so a prior delete never stores the original body. */
export async function storeText(tx: SocialTransaction, record: ChatHistoryEntry, now: number, reply?: Reply) {
  const { threadId: thread, id } = record.message;
  if (await findRecord(tx, thread, id)) return;
  const { live } = await load(tx, WAITING, waitingBody, CHAT_WAITING_MS, now);
  const matching = live.filter(({ body }) =>
    body.scope.conversation === thread && body.target === id && body.content.kind !== "read" && body.content.kind !== "text")
    .sort((a, b) => a.body.content.at - b.body.content.at ||
      (a.body.content.nonce < b.body.content.nonce ? -1 : a.body.content.nonce > b.body.content.nonce ? 1 : 0));
  for (const { row } of matching) await clear(tx, row, now);
  let mutationChanged = false;
  for (const { body: { scope, content } } of matching) {
    mutationChanged = await applyMutation(tx, record, scope.sender, content, now) || mutationChanged;
  }
  if (!record.message.deleted) await rememberQuote(tx, thread, id, reply, now);
  if (await putMessage(tx, record)) return { mutationChanged, replies: await resolveReplies(tx, thread, id, now) };
}

/** loads both stores, which expires what is due, and answers the kept unknown content and the next expiry. */
export async function sweepIn(tx: SocialTransaction, now: number) {
  const unknown = await load(tx, UNKNOWN, unknownBody, CHAT_UNKNOWN_MS, now);
  const waiting = await load(tx, WAITING, waitingBody, CHAT_WAITING_MS, now);
  const next = [
    ...unknown.live.slice(0, 1).map(({ row }) => row.updatedAt + CHAT_UNKNOWN_MS),
    ...waiting.live.slice(0, 1).map(({ row }) => row.updatedAt + CHAT_WAITING_MS),
  ].sort((a, b) => a - b)[0];
  return { unknown: unknown.live, next, evicted: unknown.evicted + waiting.evicted };
}

/** records that `version` found the content still unknown, keeping its original age. */
export async function markChecked(tx: SocialTransaction, row: OpaqueSocialRecord, item: Unknown, version: string): Promise<void> {
  await save(tx, UNKNOWN, 0, { ...item, version }, row, row.updatedAt);
}

/** the earliest backlog expiry, as one scheduled timer. */
export function createExpiry(current: CoreContext, sweep: () => Promise<unknown>) {
  let pending: { at: number; cancel: Cancel } | undefined;
  let closed = false;
  return {
    arm(at: number): void {
      const due = UnixMillisSchema.safeParse(at);
      if (closed || !due.success || (pending && pending.at <= at)) return;
      pending?.cancel();
      const armed = {
        at,
        cancel: current.clock.schedule(due.data, () => {
          if (closed || pending !== armed) return;
          pending = undefined;
          current.track(sweep());
        }),
      };
      pending = armed;
    },
    close(): void {
      closed = true;
      pending?.cancel();
      pending = undefined;
    },
  };
}
