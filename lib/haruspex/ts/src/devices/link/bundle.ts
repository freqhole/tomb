// the bundle a link hands over, read from and written to the social store: the own profile, friend
// edges and the social policy. records that fail validation are skipped on import, never fatal.

import { isAvatarHash } from "../../avatar/value.js";
import type { PeerKey } from "../../identity/index.js";
import type { SocialScope, SocialStore } from "../../social/core/contracts.js";
import { ContactProfileSchema, type ContactProfile } from "../../social/profile/contact-profile.js";
import { validateStatus } from "../../social/profile/profile.js";
import { exportSocialBundle, importSocialBundle, type SocialBundleImport } from "../../social/store/bundle.js";
import type { LinkBundle } from "./messages.js";

export async function exportLinkBundle(
  store: SocialStore, scope: SocialScope, profile: ContactProfile | null,
): Promise<LinkBundle> {
  const { friendEdges, settings } = await exportSocialBundle(store, scope);
  return {
    profile: profile === null ? null : { ...profile },
    friendEdges: friendEdges.map((edge) => ({ ...edge })),
    settings: settings === null ? null : { ...settings },
  };
}

export interface LinkBundleImport extends SocialBundleImport {
  /** the profile to adopt, or null when none came or it failed validation. */
  readonly profile: ContactProfile | null;
}

export function linkedProfile(profile: ContactProfile | null, profileStatus: LinkBundle["profileStatus"]) {
  const status = validateStatus(profileStatus);
  return {
    displayName: profile?.name ?? "",
    bio: profile?.bio ?? "",
    avatar: isAvatarHash(profile?.avatar) ? profile.avatar : null,
    accent: profile?.accent ?? null,
    status: status.ok ? status.value : null,
  };
}

export async function importLinkBundle(store: SocialStore, bundle: LinkBundle, localPeer: PeerKey): Promise<LinkBundleImport> {
  const result = await importSocialBundle(store, bundle, localPeer);
  const profile = bundle.profile === null ? undefined : ContactProfileSchema.safeParse(bundle.profile);
  return {
    imported: result.imported,
    skipped: result.skipped + (profile?.success === false ? 1 : 0),
    profile: profile?.success ? profile.data : null,
  };
}
