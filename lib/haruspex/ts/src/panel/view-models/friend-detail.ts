import { isDiscoverableApp } from "../../inbox/app-display.js";
import { compareInboxIds } from "../../inbox/state.js";
import type { PeerSnapshot } from "../../peer/api.js";
import type { AppRegistration } from "../../peer/apps.js";
import { FREQHOLE_ROLE_HIERARCHY, type FreqholeRole } from "../../permissions/role-table.js";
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

/** current access from the app host, for the subject of the detail and its viewer respectively. */
export interface FriendAppAccess extends AppRegistration {
  readonly ownerRole: FreqholeRole;
  readonly viewerRole: FreqholeRole | null;
}

export interface FriendAppView extends AppRegistration {
  readonly shared: boolean;
  /** visibility permits a knock; the host must still supply a route and enforce its own policy. */
  readonly canRequestAccess: boolean;
}

export const FRIEND_APPS_PREVIEW_LIMIT = 3;

/** a known role at or above viewer; `blocked` is a row, not access. */
function isAccessLevel(role: string): role is FreqholeRole {
  return Object.hasOwn(FREQHOLE_ROLE_HIERARCHY, role) &&
    FREQHOLE_ROLE_HIERARCHY[role as FreqholeRole] <= FREQHOLE_ROLE_HIERARCHY.viewer;
}

/** projects host-confirmed app access, never request claims or registrations alone. */
export function projectFriendApps(access: readonly FriendAppAccess[]): readonly FriendAppView[] {
  return access.flatMap(app => {
    const { id, name, description, icon, visibility, ownerRole, viewerRole } = app;
    if (typeof ownerRole !== "string" || !isAccessLevel(ownerRole)) return [];
    const shared = typeof viewerRole === "string" && isAccessLevel(viewerRole);
    const discoverable = isDiscoverableApp(app);
    return shared || discoverable ? [{ id, name, description, icon, visibility, relayUse: "use" as const, shared, canRequestAccess: discoverable && viewerRole === null }] : [];
  }).sort((a, b) => compareInboxIds(a.name, b.name) || compareInboxIds(a.id, b.id));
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
  readonly apps: readonly FriendAppView[];
  readonly appsPreview: { readonly apps: readonly FriendAppView[]; readonly moreCount: number };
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
  /** a local host adapter reads current access for this friend; absent until one is available. */
  readAppAccess?: (personId: string) => readonly FriendAppAccess[],
): FriendDetailView | undefined {
  const friend = snapshot.friends.groups.flatMap((group) => group.friends).find((row) => row.person.id === personId);
  if (!friend) return undefined;
  const apps = projectFriendApps(readAppAccess?.(personId) ?? []);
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
    apps,
    appsPreview: { apps: apps.slice(0, FRIEND_APPS_PREVIEW_LIMIT), moreCount: Math.max(0, apps.length - FRIEND_APPS_PREVIEW_LIMIT) },
    actions,
    limits: {
      tagsPerFriend: { max: effective.tagsPerFriend, current: tags.length },
      tags: { max: effective.tags, current: current.tags },
    },
  };
}
