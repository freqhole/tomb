/** what an app registration shows on the connected apps screen: the one place its description and icon are checked. */

export const APP_DESCRIPTION_MAX_CHARS = 140;
export const APP_ICON_MAX_BYTES = 64 * 1024;
/** svg is left out: avatars do not accept it either. */
export const APP_ICON_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type AppDisplayError =
  | { kind: "description-too-long" }
  | { kind: "description-control-character" }
  | { kind: "icon-not-data-url" }
  | { kind: "icon-mime-not-allowed" }
  | { kind: "icon-too-large" };

export interface AppDisplay {
  description?: string;
  icon?: string;
}

export type AppVisibility = "public" | "invite_only";

/** legacy registrations omit visibility; unknown classes are never discoverable. */
export function isDiscoverableApp({ visibility }: { visibility?: AppVisibility }): boolean {
  return visibility === undefined || visibility === "public";
}

const ICON = /^data:([^;,]*);base64,([A-Za-z0-9+/]*={0,2})$/u;

/** the description trimmed (dropped when blank) and the icon checked; counts characters as code points. */
export function validateAppDisplay(
  { description, icon }: AppDisplay,
): { ok: true; value: AppDisplay } | { ok: false; error: AppDisplayError } {
  const fail = (kind: AppDisplayError["kind"]) => ({ ok: false as const, error: { kind } });
  const trimmed = description?.trim();
  if (trimmed !== undefined) {
    if (/\p{Cc}/u.test(trimmed)) return fail("description-control-character");
    if ([...trimmed].length > APP_DESCRIPTION_MAX_CHARS) return fail("description-too-long");
  }
  if (icon !== undefined) {
    const match = ICON.exec(icon);
    if (!match || match[2].length === 0 || match[2].length % 4 !== 0) return fail("icon-not-data-url");
    if (!(APP_ICON_MIME_TYPES as readonly string[]).includes(match[1])) return fail("icon-mime-not-allowed");
    const padding = match[2].endsWith("==") ? 2 : match[2].endsWith("=") ? 1 : 0;
    if ((match[2].length / 4) * 3 - padding > APP_ICON_MAX_BYTES) return fail("icon-too-large");
  }
  return {
    ok: true,
    value: { ...(trimmed ? { description: trimmed } : {}), ...(icon !== undefined ? { icon } : {}) },
  };
}
