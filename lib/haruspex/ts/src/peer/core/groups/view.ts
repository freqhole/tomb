import type { PeerKey } from "../../../identity/index.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { GroupCard } from "../../../protocol/codegen/schema.js";
import type { GroupPort, PeerGroupsSnapshot } from "../../groups.js";

export function projectGroups(
  state: Awaited<ReturnType<GroupPort["read"]>> | undefined,
  self: PeerKey,
  person: (key: PeerKey) => PersonView,
  pictures: ReadonlyMap<string, { avatar?: string; avatarPending?: true }> = new Map(),
): PeerGroupsSnapshot {
  const view = (id: string, { avatar, created_at: createdAt, ...card }: GroupCard, owner: PeerKey,
    role: "admin" | "member") => ({
    ...card, ...(card.description === undefined ? {} : { bio: card.description }), id, owner: person(owner), role,
    ...(avatar === undefined ? {} : pictures.get(avatar.toLowerCase())),
    ...(createdAt === undefined ? {} : { createdAt }),
  });
  const member = ({ groupId, card, owner }: { groupId: string; card: GroupCard; owner: PeerKey }) =>
    view(groupId, card, owner, "member");
  return {
    owned: state?.owned.map(({ body: { groupId, card, members, pending } }) => ({
      ...view(groupId, card, self, "admin"),
      members: members.map((key) => ({
        person: person(key), role: "member", lifetime: { kind: "never" }, canManage: true,
      })),
      pendingInvites: pending.map(({ id, peer }) => ({ id, person: person(peer) })),
    })) ?? [],
    memberOf: state?.memberOf.map(({ body }) => member(body)) ?? [],
    invites: state?.invites.map(({ row, body }) => ({
      id: body.inviteId, group: member(body),
      receivedAt: row.updatedAt,
      ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt }),
    })) ?? [],
  };
}
