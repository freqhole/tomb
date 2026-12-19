import { z } from "zod";

export const ProfileFieldSchema = z.enum(["name", "avatar", "bio", "accent", "apps"]);
export type ProfileField = z.infer<typeof ProfileFieldSchema>;

export type ProfileAudience =
  | "requester" | `group:${string}` | "friend" | "relay" | "stranger" | "everyone";
export const ProfileAudienceSchema = z.custom<ProfileAudience>((value) =>
  typeof value === "string" && (
    ["requester", "friend", "relay", "stranger", "everyone"].includes(value) ||
    (value.startsWith("group:") && value.length > "group:".length)
  )
);

export const ProfileDisclosureRuleSchema = z.strictObject({
  audience: ProfileAudienceSchema,
  fields: z.array(ProfileFieldSchema),
});
export interface ProfileDisclosureRule {
  readonly audience: ProfileAudience;
  readonly fields: readonly ProfileField[];
}

export const ProfilePolicySchema = z.strictObject({
  disclosure: z.array(ProfileDisclosureRuleSchema),
});
export interface ProfilePolicy {
  readonly disclosure: readonly ProfileDisclosureRule[];
}

/** complete trusted context; neither audiences nor exact group ids are inferred. */
export const ProfileAudienceFactsSchema = z.strictObject({
  audiences: z.array(z.enum(["requester", "friend", "relay", "stranger"])),
  groups: z.array(z.string().min(1)),
});
export interface ProfileAudienceFacts {
  readonly audiences: readonly ("requester" | "friend" | "relay" | "stranger")[];
  readonly groups: readonly string[];
}

export interface ProfileDisclosure {
  readonly fields: readonly ProfileField[];
  readonly matchedRuleIndex: number | null;
}

export type ProfileDisclosureError =
  | "missing_policy" | "missing_facts" | "missing_bounds"
  | "invalid_policy" | "invalid_facts" | "invalid_bounds";
export type ProfileDisclosureResult =
  | { readonly ok: true; readonly value: ProfileDisclosure }
  | { readonly ok: false; readonly error: ProfileDisclosureError };

/** explicit v1 defaults; selecting `apps` never publishes an app without opt-in. */
export function defaultProfilePolicy(): ProfilePolicy {
  const all: ProfileField[] = ["name", "avatar", "bio", "accent", "apps"];
  return {
    disclosure: [
      { audience: "requester", fields: [...all] },
      { audience: "group:*", fields: [...all] },
      { audience: "friend", fields: [...all] },
      { audience: "relay", fields: [...all] },
      { audience: "stranger", fields: [] },
    ],
  };
}

/**
 * selects the first matching rule then intersects app bounds. missing or invalid
 * authorization data fails closed; this returns fields, not profile values.
 */
export function evaluateProfileDisclosure(
  policy: unknown,
  facts: unknown,
  allowedProfileFields: unknown,
): ProfileDisclosureResult {
  if (policy == null) return { ok: false, error: "missing_policy" };
  if (facts == null) return { ok: false, error: "missing_facts" };
  if (allowedProfileFields == null) return { ok: false, error: "missing_bounds" };
  const parsedPolicy = ProfilePolicySchema.safeParse(policy);
  if (!parsedPolicy.success) return { ok: false, error: "invalid_policy" };
  const parsedFacts = ProfileAudienceFactsSchema.safeParse(facts);
  if (!parsedFacts.success) return { ok: false, error: "invalid_facts" };
  const parsedBounds = z.array(ProfileFieldSchema).safeParse(allowedProfileFields);
  if (!parsedBounds.success) return { ok: false, error: "invalid_bounds" };

  const context = parsedFacts.data;
  for (const [index, rule] of parsedPolicy.data.disclosure.entries()) {
    const audience = rule.audience;
    const matches = audience === "everyone" ||
      (audience === "group:*"
        ? context.groups.length > 0
        : audience.startsWith("group:")
          ? context.groups.includes(audience.slice("group:".length))
          : context.audiences.some((fact) => fact === audience));
    if (matches) {
      return {
        ok: true,
        value: {
          fields: [...new Set(rule.fields.filter((field) => parsedBounds.data.includes(field)))],
          matchedRuleIndex: index,
        },
      };
    }
  }
  return { ok: true, value: { fields: [], matchedRuleIndex: null } };
}
