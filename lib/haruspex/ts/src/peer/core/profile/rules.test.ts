import { describe, expect, it } from "vitest";
import { avatarHash } from "../../../avatar/value.js";
import { defaultSocialPolicy } from "../../../social/policy/defaults.js";
import { EXTRA_MAX_BYTES } from "../../../record/extra.js";
import { readRequestProfile } from "../../../social/profile/contact-profile.js";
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
  status: { text: "at the studio", emoji: "\u{1F3A8}", clearAt: 1_700_000_060_000 },
};

it("bounds the original request card at 8,400 compact UTF-8 bytes before trimming", () => {
  const card = {
    name: "😀".repeat(64), bio: "😀".repeat(2_000), avatar: avatarHash(picture), accent: -Number.MAX_SAFE_INTEGER,
  };
  expect(new TextEncoder().encode(JSON.stringify(card)).length).toBe(8_386);
  expect(readRequestProfile({ ...card, name: `${card.name}${" ".repeat(14)}` })).toEqual(card);
  expect(readRequestProfile({ ...card, name: `${card.name}${" ".repeat(15)}` })).toBeUndefined();
});

it("keeps only valid contact data and content-addressed picture references", () => {
  expect(readRequestProfile({ name: "", avatar: picture, bio: " only this " }))
    .toEqual({ name: "", avatar: null, bio: "only this", accent: null });
  expect(readRequestProfile({ name: "", avatar: picture })).toBeUndefined();
  expect(readRequestProfile({ name: "nancy", avatar: `blake3:${"AB".repeat(32)}` })?.avatar)
    .toBe(`blake3:${"ab".repeat(32)}`);
  expect(readRequestProfile({ name: "nancy", identity: "an untrusted claim" })).toBeUndefined();
});

describe("checkPatch", () => {
  it.each([
    [{ name: "n".repeat(65) }, "display_name_too_long"],
    [{ name: "a\u0000b" }, "display_name_forbidden_character"],
    [{ bio: "𝄞".repeat(2_001) }, "bio_too_long"],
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
    [{ status: { text: "s".repeat(81) } }, "status_too_long"],
    [{ status: { text: "a\nb" } }, "status_forbidden_character"],
    [{ status: { text: "hi", emoji: "ab" } }, "status_emoji_invalid"],
    [{ status: { text: "hi", clearAt: 1_000 } }, "status_clear_at_invalid"],
    [{ status: { text: " " } }, "status_invalid"],
    [{ status: { text: "hi", mood: 1 } }, "status_invalid"],
  ] as const)("refuses %j with %s", (patch, error) => {
    expect(checkPatch(patch as never, {}, rules, 1_000)).toEqual({ ok: false, error });
  });

  it("takes a status of up to 80 characters with one emoji, and clears it with null", () => {
    const text = `${"s".repeat(79)}\u{1F600}`;
    expect(checkPatch({ status: { text: ` ${text} `, emoji: "\u{1F44D}\u{1F3FD}", clearAt: 2_000 } }, {}, rules, 1_000))
      .toEqual({ ok: true, fields: { status: { text, emoji: "\u{1F44D}\u{1F3FD}", clearAt: 2_000 } } });
    expect(checkPatch({ status: null }, {}, rules)).toEqual({ ok: true, fields: { status: null } });
  });

  it("applies the tighter app rules", () => {
    expect(checkPatch({ name: "nancy ritz" }, {}, rules.intersect(new ProfileRules(4)))).toEqual(
      { ok: false, error: "display_name_too_long" });
    expect(checkPatch({ bio: "a\nb" }, {}, rules.intersect(new ProfileRules(64, 20, 1)))).toEqual(
      { ok: false, error: "bio_too_many_lines" });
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
    expect(profileResponse(own, ["name"])).not.toHaveProperty("status");
  });

  it("gives a friend the presentation fields and only the registered namespace", () => {
    const fields = disclosedFields(policy, game, friend);
    expect(fields).toEqual(expect.arrayContaining(["name", "bio", "avatar", "accent", "ext:game"]));
    expect(profileResponse(own, fields)).toEqual({
      type: "profile-response", v: 1, username: "nancy", bio: "draws comics", avatarDataUrl: own.avatar,
      accentColor: 3, ext: { game: own.ext.game }, status: own.status,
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
