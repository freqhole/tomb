import type { PeerSnapshot } from "../../peer/api.js";
import type { PersonView } from "./add-friend.js";
import type { FriendAction, FriendView } from "./friend-list.js";
import { statusLine } from "./status.js";

export interface SharedGroupView {
  readonly id: string;
  readonly name: string;
  /** owner: you own it and the friend is a member; member: the friend owns it and you are in it. */
  readonly role: "owner" | "member";
  readonly owner: PersonView;
}

export interface FriendDetailView {
  readonly person: PersonView;
  readonly alias?: string;
  /** the person's own labels for this friend; they sync between their devices and are never sent. */
  readonly tags: readonly string[];
  readonly status?: ReturnType<typeof statusLine>;
  readonly presence: FriendView["presence"];
  readonly lastSeenAt?: number;
  readonly sharedGroups: readonly SharedGroupView[];
  /** what `peer.manageFriend(person.id, action, value)` accepts for this friend right now. */
  readonly actions: readonly FriendAction[];
  readonly limits: {
    readonly tagsPerFriend: { readonly max: number; readonly current: number };
    readonly tags: { readonly max: number; readonly current: number };
  };
}

/** the groups you and a friend are both in: ones you own that list them, and theirs that you joined. */
export function sharedGroups(groups: PeerSnapshot["groups"], personId: string): readonly SharedGroupView[] {
  return [
    ...groups.owned.filter((group) => group.members.some((member) => member.person.id === personId))
      .map((group) => ({ id: group.id, name: group.name, role: "owner" as const, owner: group.owner })),
    ...groups.memberOf.filter((group) => group.owner.id === personId)
      .map((group) => ({ id: group.id, name: group.name, role: "member" as const, owner: group.owner })),
  ].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** one accepted friend's detail screen, or undefined when they are not an accepted friend. */
export function friendDetailView(
  snapshot: Pick<PeerSnapshot, "friends" | "groups" | "limits">, personId: string,
): FriendDetailView | undefined {
  const friend = snapshot.friends.groups.flatMap((group) => group.friends).find((row) => row.person.id === personId);
  if (!friend) return undefined;
  const tags = friend.tags ?? [];
  const { effective, current } = snapshot.limits;
  const status = statusLine(friend.person);
  const actions: FriendAction[] = ["alias"];
  if (tags.length < effective.tagsPerFriend) actions.push("tag");
  if (tags.length) actions.push("untag");
  actions.push("remove", "block");
  return {
    person: friend.person,
    ...(friend.alias ? { alias: friend.alias } : {}),
    tags,
    ...(status ? { status } : {}),
    presence: friend.presence,
    ...(friend.lastSeenAt === undefined ? {} : { lastSeenAt: friend.lastSeenAt }),
    sharedGroups: sharedGroups(snapshot.groups, personId),
    actions,
    limits: {
      tagsPerFriend: { max: effective.tagsPerFriend, current: tags.length },
      tags: { max: effective.tags, current: current.tags },
    },
  };
}
