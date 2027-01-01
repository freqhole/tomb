// the own profile's pure rules: what a patch may change and which fields a profile reply discloses.

import { isAvatarData } from "../../../avatar/value.js";
import { ProfileExtSchema } from "../../../protocol/schema.js";
import { EXTRA_MAX_BYTES, EXTRA_MAX_DEPTH, measureJson } from "../../../record/extra.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { MUTUALS_KEY_NAMESPACE } from "../../../social/friend/mutuals.js";
import type { JsonValue } from "../../../social/policy/types.js";
import type { ContactProfile } from "../../../social/profile/contact-profile.js";
import {
  evaluateProfileDisclosure,
  equivalentProfileField,
  PROFILE_PRESENTATION_NAMESPACE,
  type ProfileAudienceFacts,
  type ProfileField,
  type ProfilePolicy,
  type ProfileRules,
  type ProfileRulesError,
  type ProfileStatus,
} from "../../../social/profile/profile.js";
import type { WireBody } from "../../../social/request/wire.js";

export const HOSTED_APPS_NAMESPACE = "haruspex.hosted-apps";
export const RELAY_HUBS_NAMESPACE = "haruspex.relay-hubs";
/** the opaque record kind holding each friend's profile ext. */
export const FRIEND_EXT_KIND = "peer_core_friend_ext";
// namespaces the peer itself fills, never set by a patch nor shown as an app namespace.
const peerOwnedSet = new Set([HOSTED_APPS_NAMESPACE, MUTUALS_KEY_NAMESPACE, RELAY_HUBS_NAMESPACE]);
const reserved = new Set([PROFILE_PRESENTATION_NAMESPACE, ...peerOwnedSet]);
const peerOwned = (namespace: string) => peerOwnedSet.has(namespace);

/** one app with the relay hub this peer uses for it. */
export type AppRelay = { readonly app: string; readonly key: string };

/** one app namespace of the profile: its own version `v` and whatever the app keeps beside it. */
export type ProfileExtValue = { readonly v: number; readonly [key: string]: JsonValue };

export interface OwnProfile extends Readonly<ContactProfile> {
  readonly ext: Readonly<Record<string, ProfileExtValue>>;
  /** the short status line; friends see it with the bio. it is gone once `clearAt` has passed. */
  readonly status: ProfileStatus | null;
}

/**
 * a change to the own profile; absent fields stay as they are. `avatar` takes a picture as a data
 * url (null clears it), and each `ext` namespace is replaced on its own (null removes it).
 */
export interface ProfilePatch {
  readonly name?: string;
  readonly bio?: string | null;
  readonly avatar?: string | null;
  readonly accent?: number | null;
  readonly ext?: Readonly<Record<string, ProfileExtValue | null>>;
  /** sets the status (`clearAt` must lie in the future) or, with null, clears it. */
  readonly status?: ProfileStatus | null;
}

export type ProfileUpdateError = ProfileRulesError | "accent_invalid" | "ext_invalid" | "ext_too_large";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * validates a patch against the profile rules and the extension size limit, before anything is
 * written. a status goes into `fields` with the other synced profile fields.
 */
export function checkPatch(patch: ProfilePatch, ext: OwnProfile["ext"], rules: ProfileRules, now = 0):
  | {
    readonly ok: true;
    readonly fields: Record<string, string | number | ProfileStatus | null>;
    readonly picture?: string;
    readonly ext?: Record<string, ProfileExtValue>;
  }
  | { readonly ok: false; readonly error: ProfileUpdateError } {
  const fields: Record<string, string | number | ProfileStatus | null> = {};
  if (patch.name !== undefined) {
    const valid = rules.validateDisplayName(patch.name);
    if (!valid.ok) return valid;
    fields.name = valid.value;
  }
  if (patch.bio !== undefined) {
    const valid = patch.bio === null ? { ok: true as const, value: null } : rules.validateBio(patch.bio);
    if (!valid.ok) return valid;
    fields.bio = valid.value;
  }
  if (patch.status !== undefined) {
    const valid = patch.status === null ? { ok: true as const, value: null } : rules.validateStatus(patch.status, now);
    if (!valid.ok) return valid;
    fields.status = valid.value;
  }
  if (patch.accent !== undefined) {
    if (patch.accent !== null && !Number.isSafeInteger(patch.accent)) return { ok: false, error: "accent_invalid" };
    fields.accent = patch.accent;
  }
  let picture: string | undefined;
  if (patch.avatar === null) fields.avatar = null;
  else if (patch.avatar !== undefined) {
    const valid = rules.validateAvatar(patch.avatar);
    if (!valid.ok) return valid;
    // a hash alone names a picture this peer may not hold; a new picture is set by its data.
    if (!isAvatarData(patch.avatar)) return { ok: false, error: "avatar_invalid" };
    picture = patch.avatar;
  }
  if (patch.ext === undefined) return { ok: true, fields, picture };
  const next: Record<string, ProfileExtValue> = { ...ext };
  for (const [namespace, value] of Object.entries(patch.ext)) {
    if (!namespace || reserved.has(namespace)) {
      return { ok: false, error: "ext_invalid" };
    }
    if (value === null) delete next[namespace];
    else if (!isPlainObject(value) || !Number.isSafeInteger(value.v) || value.v < 1) return { ok: false, error: "ext_invalid" };
    else next[namespace] = value;
  }
  try {
    const { bytes, depth } = measureJson(next);
    if (bytes > EXTRA_MAX_BYTES || depth > EXTRA_MAX_DEPTH) return { ok: false, error: "ext_too_large" };
  } catch {
    return { ok: false, error: "ext_invalid" };
  }
  return ProfileExtSchema.safeParse(next).success ? { ok: true, fields, picture, ext: next } : { ok: false, error: "ext_invalid" };
}

const isAppNamespace = (field: ProfileField) =>
  field.startsWith("ext:") && field !== `ext:${PROFILE_PRESENTATION_NAMESPACE}`;

/**
 * the one disclosure rule for this peer's own profile. the person's stored policy picks the
 * presentation fields within the app's bounds (by default friends get them and strangers get
 * nothing). an app namespace is revealed only to an audience the stored policy shows `apps` to,
 * only when the app registered it in `app` (`PeerOptions.profileDisclosure`), and only to the
 * audience declared there; an unregistered namespace is never revealed to anyone.
 */
export function disclosedFields(
  { profile, appBounds }: Pick<SocialSnapshot["policy"], "profile" | "appBounds">,
  app: ProfilePolicy | undefined,
  facts: ProfileAudienceFacts,
): readonly ProfileField[] {
  const own = evaluateProfileDisclosure(profile, facts, appBounds.allowedProfileFields);
  if (!own.ok) return [];
  const registered = app?.disclosure.flatMap(({ fields }) => fields.filter(isAppNamespace)) ?? [];
  const ext = app && own.value.fields.includes("apps") ? evaluateProfileDisclosure(app, facts, registered) : undefined;
  return [...own.value.fields.filter((field) => !isAppNamespace(field)), ...(ext?.ok ? ext.value.fields : [])];
}

export function disclosedCard(profile: ContactProfile, fields: readonly ProfileField[]): ContactProfile {
  const has = (field: ProfileField) => fields.some((shown) => equivalentProfileField(shown, field));
  return {
    name: has("name") ? profile.name : "",
    bio: has("bio") ? profile.bio : null,
    avatar: has("avatar") ? profile.avatar : null,
    accent: has("accent") ? profile.accent : null,
  };
}

/**
 * a profile-response carrying only the disclosed fields; the rest go out empty, as the wire requires.
 * `friendOnly` ext (the mutuals key) is added as given, for an accepted friend only; `hubs`, for a
 * friend, name the relay hub of each disclosed app.
 */
export function profileResponse(profile: OwnProfile, fields: readonly ProfileField[],
  friendOnly: Readonly<Record<string, ProfileExtValue>> = {}, hubs: readonly AppRelay[] = []): WireBody {
  const { name, bio, avatar, accent } = disclosedCard(profile, fields);
  const ext = [...Object.entries(profile.ext).filter(([namespace]) =>
    !peerOwned(namespace) && fields.includes(`ext:${namespace}`)), ...Object.entries(friendOnly)];
  const apps = Object.fromEntries(hubs.filter(({ app }) => ext.some(([namespace]) => namespace === app))
    .map(({ app, key }) => [app, key]));
  if (Object.keys(apps).length) ext.push([RELAY_HUBS_NAMESPACE, { v: 1, apps }]);
  return {
    type: "profile-response",
    v: 1,
    username: name,
    bio: bio ?? "",
    avatarDataUrl: avatar ?? "",
    ...(accent !== null ? { accentColor: accent } : {}),
    ...(ext.length ? { ext: Object.fromEntries(ext) } : {}),
    ...(fields.some(field => equivalentProfileField(field, "bio")) && profile.status !== null ? { status: profile.status } : {}),
  };
}

/** each namespace with its version; one without a valid version is not shown. */
export function extVersions(ext: unknown): Readonly<Record<string, number>> {
  if (!isPlainObject(ext)) return {};
  return Object.fromEntries(Object.entries(ext).flatMap(([namespace, value]) =>
    !peerOwned(namespace) && isPlainObject(value) && Number.isSafeInteger(value.v) && (value.v as number) >= 1
      ? [[namespace, value.v as number]] : []));
}
