import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import type { ConnectedAppView } from "../../../panel/view-models/consent.js";
import { FREQHOLE_ROLE_HIERARCHY, type RoleHierarchy } from "../../../permissions/role-table.js";
import type { StorageUsage } from "../relays/storage-usage.jsx";

/** how the person using the panel relates to an app. */
export type AppAccess = "admin" | "member" | "pending" | "none";
/** a role on the app's own ladder (`AppView.roles`); haruspex's viewer, member and admin when it names none. */
export type AppRole = string;
export type AppKnockDecision = "approve" | "decline" | "ignore";

export interface AppMemberView {
  person: PersonView;
  role: AppRole;
}

/** a request someone sent to get into an app; only an app's admins see these. */
export interface AppKnockView {
  id: string;
  person: PersonView;
  message?: string;
  /** unix ms or an ISO date. */
  receivedAt?: number | string;
  /**
   * what this admin already shares with the requester.
   * other-app and brand-new trust need authoritative identity-to-account plus membership facades;
   * mutual-friend trust needs an authoritative admin-side friend graph. those facades are gaps,
   * so this lane emits only direct confirmed-friend matches.
   */
  trust?: { friend?: boolean; mutualFriends?: readonly string[]; apps?: readonly string[] };
}

/** an invite an admin made; "open" can still be used. */
export type AppInviteStatus = "open" | "used" | "expired" | "revoked";

/** admins only: an invite to the app and who joined with it. needs: ADMIN-1b invite list */
export interface AppInviteView {
  id: string;
  /** a role from the app's ladder, always below admin (see `inviteRoles`). */
  role: string;
  /** the link to share; every form of it (https, app scheme, plain code) carries the same invite. */
  link: string;
  status: AppInviteStatus;
  uses: number;
  /** no limit when absent. */
  maxUses?: number;
  /** unix ms or an ISO date; never expires when absent. */
  expiresAt?: number | string;
  joined?: readonly PersonView[];
}

/** the admin's profile always travels in the invite, so the person joining can also add them as a friend. */
export interface AppInviteDraft {
  role: string;
  /** never expires when absent. */
  expiresInDays?: number;
  /** no limit when absent. */
  maxUses?: number;
}

/**
 * the roles an invite may grant: every role on the app's ladder below admin, least privileged first.
 * admin is never offered, so a leaked link cannot hand out control of the app.
 */
export function inviteRoles(hierarchy: RoleHierarchy<string> = FREQHOLE_ROLE_HIERARCHY): string[] {
  const admin = hierarchy.admin ?? 0;
  return Object.entries(hierarchy).filter(([role, level]) => level > admin && role !== "blocked")
    .sort(([, a], [, b]) => b - a).map(([role]) => role);
}

/** the roles an admin can give a member: every role on the app's ladder, most privileged first. */
export function memberRoles(hierarchy: RoleHierarchy<string> = FREQHOLE_ROLE_HIERARCHY): string[] {
  return Object.entries(hierarchy).filter(([role, level]) => level >= (hierarchy.admin ?? 0) && role !== "blocked" && role !== "root")
    .sort(([, a], [, b]) => a - b).map(([role]) => role);
}

/** an app that relays (see `ConnectedAppView.relay`), plus what its admins see. */
export interface AppRelayView extends NonNullable<ConnectedAppView["relay"]> {
  /** admins: the app holds items for its members while they are offline. needs: hub holding policy. */
  holdsForMembers?: boolean;
  /** how long the app keeps a held item. needs: hub class limits. */
  retentionDays?: number;
  /** admins: what the app's relay stores. needs: hub usage report. */
  storage?: StorageUsage;
}

/** an admin let this person in without a request; shown under notifications. needs: peer.appGrants */
export interface AppAddedView {
  by: PersonView;
  /** unix ms or an ISO date. */
  at?: number | string;
}

export interface AppView {
  id: string;
  name: string;
  /** an image url or data uri. */
  icon?: string;
  description?: string;
  access: AppAccess;
  /** admins only. */
  members?: readonly AppMemberView[];
  /** admins only: pending requests to get in. */
  knocks?: readonly AppKnockView[];
  /** admins only, newest first. */
  invites?: readonly AppInviteView[];
  /** the app's own role ladder when it names its roles; haruspex's viewer, member, admin otherwise. */
  roles?: RoleHierarchy<string>;
  relay?: AppRelayView;
  relayUse?: ConnectedAppView["relayUse"];
  added?: AppAddedView;
  /** why the last action on this app failed, shown on its detail until the next one succeeds. */
  error?: string;
}

export interface AppDetailsPatch {
  name: string;
  description: string;
  /** null clears the icon; undefined keeps it. */
  icon?: string | null;
}

/**
 * the apps the host knows about. the panel shows them on profiles, opens an app's detail from
 * there, and lists the access requests of apps this person administers under notifications.
 * the handlers are optional; an action without one is not offered.
 */
export interface AppDirectory {
  apps: readonly AppView[];
  /** app ids or names a person uses, beyond the app namespaces on their profile. */
  usedBy?: (personId: string) => readonly string[] | undefined;
  /** `useRelay` is sent only for an app that relays. */
  onKnock?: (appId: string, request: { username: string; message: string; useRelay?: boolean }) => void;
  /** bound to `peer.apps.setRelayUse`. */
  onRelayUse?: (appId: string, use: "use" | "off") => void;
  onRelayHolding?: (appId: string, holdsForMembers: boolean) => void;
  /** `role` is what an approval grants; the host picks its default when absent. `lifetime` is sent only with `canSetLifetime`. */
  onKnockDecision?: (appId: string, knockId: string, decision: AppKnockDecision, role?: AppRole, lifetime?: GrantLifetime) => void;
  /** the host can end an approved person's access after a while; app hosts cannot take an expiry yet. */
  canSetLifetime?: boolean;
  onUpdate?: (appId: string, patch: AppDetailsPatch) => void;
  onMemberRole?: (appId: string, personId: string, role: AppRole) => void;
  onRemoveMember?: (appId: string, personId: string) => void;
  /** resolves to the new invite so it can be shared right away. */
  onCreateInvite?: (appId: string, draft: AppInviteDraft) => Promise<AppInviteView | undefined>;
  onRevokeInvite?: (appId: string, inviteId: string) => void;
  /** delivers an open invite to a friend's inbox. needs: share send to a friend (INVITE-ADMIN-WIRE). */
  onSendInvite?: (appId: string, inviteId: string, friendId: string) => Promise<boolean>;
  /** false when `onUpdate` cannot clear an icon, so removing one is not offered. */
  canClearIcon?: boolean;
}

function canonicalPeerKey(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const parsed = parsePeerKey(text);
  return parsed.ok ? parsed.peer_key : undefined;
}

/** add only a positive friend signal when requester and friend ids directly canonicalize to the same key. */
export function withDirectFriendTrust(directory: AppDirectory, friends: readonly PersonView[]): AppDirectory {
  const friendIds = new Set(friends.flatMap(friend => {
    const id = canonicalPeerKey(friend.id);
    return id ? [id] : [];
  }));
  return {
    ...directory,
    apps: directory.apps.map(app => {
      if (app.access !== "admin" || !app.knocks?.length) return app;
      return {
        ...app,
        knocks: app.knocks.map(knock => {
          const requesterId = canonicalPeerKey(knock.person.id);
          if (!requesterId || !friendIds.has(requesterId)) return knock;
          return { ...knock, trust: { ...knock.trust, friend: true } };
        }),
      };
    }),
  };
}

/** the directory entry for an app id or name, matched without regard to case. */
export function findApp(directory: AppDirectory | undefined, idOrName: string): AppView | undefined {
  const needle = idOrName.toLocaleLowerCase();
  return directory?.apps.find(app => app.id.toLocaleLowerCase() === needle || app.name.toLocaleLowerCase() === needle);
}

const viewTime = (value: number | string | undefined) => {
  if (value === undefined) return undefined;
  const at = typeof value === "number" ? value : Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
};

export const knockTime = (knock: AppKnockView) => viewTime(knock.receivedAt);
export const addedTime = (added: AppAddedView) => viewTime(added.at);
export const inviteExpiry = (invite: AppInviteView) => viewTime(invite.expiresAt);
