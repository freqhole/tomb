import { FREQHOLE_ROLE_HIERARCHY } from "../permissions/role-table.js";
import type { FreqholeRole } from "../permissions/role-table.js";
import type { GrantPreviewError, GroupGrantPreview } from "./types.js";

/** validate a preview and report whether an offer requires strong authorization. */
export function groupGrantRequiresStrong(
  group: string,
  preview: GroupGrantPreview,
): { ok: true; value: boolean } | { ok: false; error: GrantPreviewError } {
  const invalid = { ok: false, error: { kind: "invalid-grant-data" } } as const;
  const roleLevel = (role: unknown): number | undefined =>
    typeof role === "string" && Object.hasOwn(FREQHOLE_ROLE_HIERARCHY, role)
      ? FREQHOLE_ROLE_HIERARCHY[role as FreqholeRole]
      : undefined;
  if (!group || !preview || preview.group !== group || !Array.isArray(preview.resources)) return invalid;
  const maximum = roleLevel(preview.maxRole);
  if (maximum === undefined || preview.maxRole === "root") return invalid;
  for (const grant of preview.resources) {
    if (!grant || typeof grant.app !== "string" || !grant.app ||
        typeof grant.resource !== "string" || !grant.resource) return invalid;
    const level = roleLevel(grant.role);
    if (level === undefined || grant.role === "root" || level < maximum) return invalid;
  }
  return { ok: true, value: preview.maxRole === "admin" };
}
