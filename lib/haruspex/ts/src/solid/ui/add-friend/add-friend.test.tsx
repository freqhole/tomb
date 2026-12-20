// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import type { AddFriendViewModel, PersonView } from "../../../panel/view-models/add-friend.js";
import { AddFriendSheet, PersonRow, ProfileCard, StatusBadge } from "./add-friend.jsx";

const person: PersonView = {
  id: "nancy",
  name: "nancy",
  initials: "N",
  tone: "pink",
  description: "you",
};

const model: AddFriendViewModel = {
  state: "composing",
  tab: "link",
  person,
  introduction: "",
  peerId: "",
  status: "composing",
  detail: "review what nancy shared before sending.",
};

describe("add friend ui classes and labels", () => {
  it("keeps default landmark labels and allows per-instance overrides", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <>
        <AddFriendSheet model={model} />
        <AddFriendSheet model={model} ariaLabel="add a friend for nancy" navigationAriaLabel="ways to add a friend for nancy" />
      </>
    ), host);

    const sheets = host.querySelectorAll(".hx-sheet");
    expect(sheets[0]?.getAttribute("aria-label")).toBe("add a friend");
    expect(sheets[0]?.querySelector("nav")?.getAttribute("aria-label")).toBe("ways to add a friend");
    expect(sheets[1]?.getAttribute("aria-label")).toBe("add a friend for nancy");
    expect(sheets[1]?.querySelector("nav")?.getAttribute("aria-label")).toBe("ways to add a friend for nancy");
    dispose();
  });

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
    expect(host.querySelector(".hx-person__copy span")?.classList.contains("person-description")).toBe(true);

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
