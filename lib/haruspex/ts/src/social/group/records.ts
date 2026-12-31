// group records are opaque social records; device sync carries them whole between one identity's devices.
import { z } from "zod";
import { peerKeyText } from "../../devices/schema.js";
import { GroupCardSchema, GroupInviteSchema } from "../../protocol/codegen/schema.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../core/contracts.js";
import { SOCIAL_LIMIT_BOUNDS } from "../core/limits.js";
import { RecordIdSchema, type UnixMillis } from "../core/primitives.js";
import { SocialStoreError } from "../core/store-error.js";
import type { JsonValue } from "../policy/types.js";

// the record bounds are the policy ceilings; the effective limits are checked by the peer.
const { groupMembers: { max: maxMembers }, pendingInvites: { max: maxPending } } = SOCIAL_LIMIT_BOUNDS;
const { group_id, invite_id, expires_at } = GroupInviteSchema.shape;
const ownedBody = z.strictObject({
  groupId: group_id,
  card: GroupCardSchema,
  members: z.array(peerKeyText).max(maxMembers),
  pending: z.array(z.strictObject({ id: invite_id, peer: peerKeyText })).max(maxPending),
}).refine(({ members, pending }) =>
  members.length + pending.length <= maxMembers &&
  new Set([...members, ...pending.map(({ peer }) => peer)]).size === members.length + pending.length &&
  new Set(pending.map(({ id }) => id)).size === pending.length, "invalid group roster");
const membershipBody = z.strictObject({
  groupId: group_id,
  inviteId: invite_id,
  owner: peerKeyText,
  card: GroupCardSchema,
  status: z.enum(["pending", "member"]),
  expiresAt: expires_at,
  // the owner device that signed the invite; replies go to it, since group records live on that device.
  device: peerKeyText.optional(),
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

export const GROUP_KIND = "peer_group";
export const MEMBERSHIP_KIND = "peer_group_membership";
export const groupKey = ({ groupId }: z.output<typeof ownedBody>) => groupId;
export const membershipKey = ({ owner, inviteId }: z.output<typeof membershipBody>) => JSON.stringify([owner, inviteId]);
export { membershipBody, ownedBody };

export const ownedGroups = recordKind(GROUP_KIND, ownedBody, groupKey);
export const memberships = recordKind(MEMBERSHIP_KIND, membershipBody, membershipKey);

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
