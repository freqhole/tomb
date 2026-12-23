import { describe, expect, it } from "vitest";
import { avatarHash } from "../../../avatar/value.js";
import { defaultSocialPolicy } from "../../../social/policy/defaults.js";
import { EXTRA_MAX_BYTES } from "../../../record/extra.js";
import { ProfileRules, type ProfileAudienceFacts, type ProfilePolicy } from "../../../social/profile/profile.js";
import { checkPatch, disclosedFields, profileResponse, type OwnProfile } from "./rules.js";

const rules = new ProfileRules();
const picture = "data:image/png;base64,AA==";
const friend: ProfileAudienceFacts = { audiences: ["friend"], groups: [] };
const stranger: ProfileAudienceFacts = { audiences: ["stranger"], groups: [] };
const policy = defaultSocialPolicy();
const game: ProfilePolicy = { disclosure: [{ audience: "friend", fields: ["ext:game"] }] };
const own: OwnProfile = {
  name: "nancy", bio: "draws comics", avatar: avatarHash(picture), accent: 3,
  ext: { game: { v: 2, level: 4 }, notes: { v: 1, text: "private" } },
};

describe("checkPatch", () => {
  it.each([
    [{ name: "n".repeat(65) }, "display_name_too_long"],
    [{ name: "a\u0000b" }, "display_name_forbidden_character"],
    [{ bio: "b".repeat(501) }, "bio_too_long"],
    [{ bio: "a\nb\nc\nd\ne\nf\ng\nh\ni" }, "bio_too_many_lines"],
    [{ bio: "a\u202eb" }, "bio_forbidden_character"],
    [{ avatar: `data:image/png;base64,${"A".repeat(1_474_560)}` }, "avatar_too_large"],
    [{ avatar: "not a picture" }, "avatar_invalid"],
    [{ avatar: avatarHash(picture) }, "avatar_invalid"],
    [{ accent: 1.5 }, "accent_invalid"],
    [{ ext: { game: { level: 1 } } }, "ext_invalid"],
    [{ ext: { game: { v: 0 } } }, "ext_invalid"],
    [{ ext: { presentation: { v: 1 } } }, "ext_invalid"],
    [{ ext: { game: { v: 1, big: 2 ** 60 } } }, "ext_invalid"],
    [{ ext: { game: { v: 1, text: "x".repeat(EXTRA_MAX_BYTES) } } }, "ext_too_large"],
  ] as const)("refuses %j with %s", (patch, error) => {
    expect(checkPatch(patch as never, {}, rules)).toEqual({ ok: false, error });
  });

  it("applies the tighter app rules", () => {
    expect(checkPatch({ name: "nancy ritz" }, {}, rules.intersect(new ProfileRules(4)))).toEqual(
      { ok: false, error: "display_name_too_long" });
  });

  it("normalizes text, takes a picture by its data and clears with null", () => {
    expect(checkPatch({ name: "  nancy ", bio: null, accent: null, avatar: picture }, {}, rules))
      .toEqual({ ok: true, fields: { name: "nancy", bio: null, accent: null }, picture });
    expect(checkPatch({ avatar: null }, {}, rules)).toEqual({ ok: true, fields: { avatar: null } });
  });

  it("changes one namespace without touching another, and removes with null", () => {
    const changed = checkPatch({ ext: { game: { v: 3 } } }, own.ext, rules);
    expect(changed).toMatchObject({ ext: { game: { v: 3 }, notes: own.ext.notes } });
    expect(checkPatch({ ext: { notes: null } }, own.ext, rules)).toMatchObject({ ext: { game: own.ext.game } });
  });
});

describe("disclosedFields", () => {
  it("gives a stranger nothing under the defaults", () => {
    expect(disclosedFields(policy, game, stranger)).toEqual([]);
    expect(profileResponse(own, disclosedFields(policy, game, stranger)))
      .toEqual({ type: "profile-response", v: 1, username: "", bio: "", avatarDataUrl: "" });
  });

  it("gives a friend the presentation fields and only the registered namespace", () => {
    const fields = disclosedFields(policy, game, friend);
    expect(fields).toEqual(expect.arrayContaining(["name", "bio", "avatar", "accent", "ext:game"]));
    expect(profileResponse(own, fields)).toEqual({
      type: "profile-response", v: 1, username: "nancy", bio: "draws comics", avatarDataUrl: own.avatar,
      accentColor: 3, ext: { game: own.ext.game },
    });
  });

  it("never reveals an unregistered namespace, even when the stored policy names it", () => {
    const named = { ...policy, profile: { disclosure: [{ audience: "everyone" as const, fields: ["name" as const, "ext:notes" as const] }] },
      appBounds: { ...policy.appBounds, allowedProfileFields: [...policy.appBounds.allowedProfileFields, "ext:notes" as const] } };
    for (const facts of [friend, stranger, { audiences: ["friend"], groups: ["g"] } as const]) {
      expect(disclosedFields(named, game, facts)).not.toContain("ext:notes");
      expect(disclosedFields(policy, undefined, facts).filter((field) => field.startsWith("ext:") && field !== "ext:presentation"))
        .toEqual([]);
    }
  });

  it("reveals a registered namespace only to the declared audience, within the person's policy", () => {
    const everyone: ProfilePolicy = { disclosure: [{ audience: "everyone", fields: ["ext:game"] }] };
    expect(disclosedFields(policy, everyone, stranger)).toEqual([]);
    const relayOnly: ProfilePolicy = { disclosure: [{ audience: "relay", fields: ["ext:game"] }] };
    expect(disclosedFields(policy, relayOnly, friend)).not.toContain("ext:game");
    const hidden = { ...policy, profile: { disclosure: [{ audience: "friend" as const, fields: ["name" as const] }] } };
    expect(disclosedFields(hidden, game, friend)).toEqual(["name"]);
  });
});
