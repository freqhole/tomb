// group records are owner-bound opaque social records, not sibling-sync or relay records.
import { z } from "zod";
import { peerKeyText } from "../../devices/wire.js";
import { GroupCardSchema, GroupInviteSchema } from "../../protocol/codegen/schema.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../core/contracts.js";
import { RecordIdSchema, type UnixMillis } from "../core/primitives.js";
import { SocialStoreError } from "../core/store-error.js";
import type { JsonValue } from "../policy/types.js";

export const MAX_GROUPS = 64;
export const MAX_MEMBERS = 256;
export const MAX_PENDING_INVITES = 32;

const { group_id, invite_id, expires_at } = GroupInviteSchema.shape;
const ownedBody = z.strictObject({
  groupId: group_id,
  card: GroupCardSchema,
  members: z.array(peerKeyText).max(MAX_MEMBERS),
  pending: z.array(z.strictObject({ id: invite_id, peer: peerKeyText })).max(MAX_PENDING_INVITES),
}).refine(({ members, pending }) =>
  members.length + pending.length <= MAX_MEMBERS &&
  new Set([...members, ...pending.map(({ peer }) => peer)]).size === members.length + pending.length &&
  new Set(pending.map(({ id }) => id)).size === pending.length, "invalid group roster");
const membershipBody = z.strictObject({
  groupId: group_id,
  inviteId: invite_id,
  owner: peerKeyText,
  card: GroupCardSchema,
  status: z.enum(["pending", "member"]),
  expiresAt: expires_at,
});

function recordKind<T extends JsonValue>(kind: string, schema: z.ZodType<T>, keyOf: (value: T) => string) {
  const limits = DEFAULT_RECORD_LIMITS;
  return {
    async list(tx: SocialTransaction) {
      return (await tx.listOpaque(kind, limits)).map((row) => {
        const body = schema.parse(row.value);
        if (row.version !== 1 || row.id !== keyOf(body)) {
          throw new SocialStoreError("corrupt_record", `invalid ${kind} record`, row.id);
        }
        return { row, body };
      });
    },
    async put(tx: SocialTransaction, body: T, at: UnixMillis, previous?: OpaqueSocialRecord, deleted = false) {
      const value = schema.parse(body);
      const id = RecordIdSchema.parse(keyOf(value));
      await tx.compareExchangeOpaque(kind, id, previous?.revision ?? null, {
        recordKind: kind, id, value, updatedAt: at, version: 1,
        revision: (previous?.revision ?? -1) + 1, deletedAt: deleted ? at : null,
      }, limits);
    },
  };
}

export const ownedGroups = recordKind("peer_group", ownedBody, ({ groupId }) => groupId);
export const memberships = recordKind("peer_group_membership", membershipBody,
  ({ owner, inviteId }) => JSON.stringify([owner, inviteId]));

export async function groupRecords(tx: SocialTransaction, now: UnixMillis) {
  const live = ({ row }: { row: OpaqueSocialRecord }) => row.deletedAt === null;
  const newest = (a: { row: OpaqueSocialRecord }, b: { row: OpaqueSocialRecord }) => b.row.updatedAt - a.row.updatedAt;
  const owned = (await ownedGroups.list(tx)).filter(live).sort(newest);
  const allMemberships = await memberships.list(tx);
  const active = allMemberships.filter(live).sort(newest);
  return {
    owned,
    memberOf: active.filter(({ body }) => body.status === "member"),
    invites: active.filter(({ body }) => body.status === "pending" && (body.expiresAt ?? Infinity) > now),
    allMemberships,
  };
}

export async function readGroupRecords(store: SocialStore, now: UnixMillis) {
  const tx = await store.begin();
  try {
    return await groupRecords(tx, now);
  } finally {
    await tx.rollback();
  }
}
