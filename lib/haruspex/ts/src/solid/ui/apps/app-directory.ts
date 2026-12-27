import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { StorageUsage } from "../relays/storage-usage.jsx";

/** how the person using the panel relates to an app. */
export type AppAccess = "admin" | "member" | "pending" | "none";
export type AppRole = "admin" | "member";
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
}

/**
 * an app that relays: it holds items while their recipients are offline. present only when the app
 * offers relaying. needs: the app's relay key from its host or knock reply, bound to `peer.settings.setRelayPolicy`.
 */
export interface AppRelayView {
  /** this device hands items to the app while friends are offline; on by default. */
  use: boolean;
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
  relay?: AppRelayView;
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
  onRelayUse?: (appId: string, use: boolean) => void;
  onRelayHolding?: (appId: string, holdsForMembers: boolean) => void;
  onKnockDecision?: (appId: string, knockId: string, decision: AppKnockDecision) => void;
  onUpdate?: (appId: string, patch: AppDetailsPatch) => void;
  onMemberRole?: (appId: string, personId: string, role: AppRole) => void;
  onRemoveMember?: (appId: string, personId: string) => void;
  /** false when `onUpdate` cannot clear an icon, so removing one is not offered. */
  canClearIcon?: boolean;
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
