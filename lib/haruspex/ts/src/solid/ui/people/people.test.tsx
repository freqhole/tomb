// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { accentToHex, accentToneFor } from "../../../state/accent-color.js";
import { MemberAvatarStack } from "./member-avatar-stack.jsx";
import { PersonRow } from "./person-row.jsx";
import { ProfileCard } from "./profile-card.jsx";
import { StatusBadge } from "./status-badge.jsx";

const person: PersonView = {
  id: "nancy",
  name: "nancy",
  initials: "N",
  tone: "pink",
  description: "you",
};

describe("people ui classes", () => {
  it("applies slot classes while retaining the legacy class prop", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <>
        <PersonRow
          person={person}
          class="legacy-person"
          classes={{ root: "person-root", avatar: "person-avatar", copy: "person-copy", name: "person-name", description: "person-description" }}
        />
        <ProfileCard
          person={person}
          class="legacy-profile"
          classes={{ root: "profile-root", eyebrow: "profile-eyebrow", personRow: { root: "profile-person" } }}
        />
        <StatusBadge text="pending" class="legacy-status" classes={{ root: "status-root" }} />
      </>
    ), host);

    expect(host.querySelector(".hx-person")?.classList.contains("legacy-person")).toBe(true);
    expect(host.querySelector(".hx-person")?.classList.contains("person-root")).toBe(true);
    expect(host.querySelector(".hx-avatar")?.classList.contains("person-avatar")).toBe(true);
    expect(host.querySelector(".hx-person__copy")?.classList.contains("person-copy")).toBe(true);
    expect(host.querySelector(".hx-person__copy strong")?.classList.contains("person-name")).toBe(true);
    expect(host.querySelector(".hx-person__bio")?.classList.contains("person-description")).toBe(true);

    const profile = host.querySelector(".hx-profile");
    expect(profile?.classList.contains("legacy-profile")).toBe(true);
    expect(profile?.classList.contains("profile-root")).toBe(true);
    expect(profile?.querySelector(".hx-eyebrow")?.classList.contains("profile-eyebrow")).toBe(true);
    expect(profile?.querySelector(".hx-person")?.classList.contains("profile-person")).toBe(true);

    const status = host.querySelector(".hx-status");
    expect(status?.classList.contains("legacy-status")).toBe(true);
    expect(status?.classList.contains("status-root")).toBe(true);
    dispose();
  });
});

describe("avatar colors", () => {
  it("uses a chosen accent, then a palette tone, then a tone that stays put for the same id", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <MemberAvatarStack max={4} members={[
        { id: "irma", name: "irma", accent: 0x123456 },
        { id: "sluggo", name: "sluggo", accent: "teal" },
        { id: "fritzi", name: "fritzi" },
        { id: "fritzi", name: "fritzi again" },
      ]} />
    ), host);
    try {
      const [chosen, named, derived, again] = Array.from(host.querySelectorAll<HTMLElement>(".hx-avatar-stack__member"));
      expect(chosen.style.getPropertyValue("--hx-avatar-accent")).toBe(accentToHex(0x123456));
      expect(named.classList.contains("hx-avatar--teal")).toBe(true);
      expect(derived.classList.contains(`hx-avatar--${accentToneFor("fritzi")}`)).toBe(true);
      expect(again.className).toBe(derived.className);
    } finally {
      dispose();
    }
  });
});
