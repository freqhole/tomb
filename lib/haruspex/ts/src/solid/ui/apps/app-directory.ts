import type { PersonView } from "../../../panel/view-models/add-friend.js";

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
  onKnock?: (appId: string, request: { username: string; message: string }) => void;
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

export const knockTime = (knock: AppKnockView) => {
  if (knock.receivedAt === undefined) return undefined;
  const at = typeof knock.receivedAt === "number" ? knock.receivedAt : Date.parse(knock.receivedAt);
  return Number.isNaN(at) ? undefined : at;
};
