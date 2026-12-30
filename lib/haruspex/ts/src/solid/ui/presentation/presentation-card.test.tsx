// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { PROFILE_AVATAR_MAX_BYTES, PROFILE_DISPLAY_NAME_MAX_CHARS } from "../../../social/profile/profile.js";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { AvatarWithStatus, HxPresentationCard, type AvatarPresence } from "./index.js";
import { HxPersonAbout } from "./presentation-card.jsx";

it.each([false, true])("discloses long bios without losing the full text (profile reference: %s)", (profileRef) => {
  const host = document.body.appendChild(document.createElement("div"));
  const full = `first\nsecond\nthird\n${"𐐷".repeat(1_981)}`;
  const [bio, setBio] = createSignal(full);
  const name = "𐐷".repeat(PROFILE_DISPLAY_NAME_MAX_CHARS + 1);
  const dispose = render(() => profileRef
    ? <PersonRow profileRef person={{ id: "nancy", name, bio: bio(), initials: "N", tone: "pink", description: "" }} />
    : <HxPresentationCard card={{ name, bio: bio() }} />, host);
  try {
    if (!profileRef) expect(host.querySelector("strong")?.textContent).toBe(`${"𐐷".repeat(PROFILE_DISPLAY_NAME_MAX_CHARS - 1)}…`);
    const renderedBio = () => host.querySelector(".hx-person__bio")?.textContent;
    const toggle = host.querySelector<HTMLButtonElement>(".hx-person__bio-toggle")!;
    expect(toggle.parentElement?.closest("button")).toBeNull();
    expect(renderedBio()).toBe("first\nsecond\nthird…");
    expect(toggle.textContent?.trim()).toBe("more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(renderedBio()).toBe(full);
    expect(toggle.textContent?.trim()).toBe("show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(renderedBio()).toBe("first\nsecond\nthird…");
    setBio("short bio");
    expect(host.textContent).toContain("short bio");
    expect(host.querySelector(".hx-person__bio-toggle")).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});

it("keeps the whole bio behind more even when it is one long line", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const bio = "𐐷".repeat(2_000);
  const dispose = render(() => <HxPresentationCard card={{ name: "nancy", bio }} />, host);
  try {
    const button = host.querySelector("button")!;
    const text = host.querySelector(".hx-person__bio")!;
    expect(text.textContent).toBe(`${"𐐷".repeat(239)}…`);
    button.click();
    expect(text.textContent).toBe(bio);
  } finally {
    dispose();
    host.remove();
  }
});
it("renders only bounded inline pictures and falls back when absent or undecodable", () => {
  const host = document.createElement("div");
  const data = "data:image/png;base64,AAAA";
  const [picture, setPicture] = createSignal<string | null>();
  const dispose = render(() => <HxPresentationCard card={{ name: "nancy", avatar: data, picture: picture() }} />, host);
  try {
    expect(host.querySelector("img")?.getAttribute("src")).toBe(data);
    setPicture(null);
    expect(host.querySelector("img")).toBeNull();
    setPicture(data);
    host.querySelector("img")?.dispatchEvent(new Event("error"));
    for (const value of [data, undefined, "https://example.test/avatar.png", `blake3:${"0".repeat(64)}`, "data:image/png;base64,!", `data:image/png;base64,${"A".repeat(PROFILE_AVATAR_MAX_BYTES)}`]) {
      setPicture(value);
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector(".hx-avatar")?.getAttribute("data-glyph")).toBe("N");
    }
  } finally {
    dispose();
  }
});

it("puts the presence dot on any avatar with a text alternative outside the hidden avatar", () => {
  const host = document.createElement("div");
  const [presence, setPresence] = createSignal<AvatarPresence | undefined>("online");
  const [announce, setAnnounce] = createSignal(true);
  const dispose = render(() => (
    <>
      <HxPresentationCard card={{ name: "nancy" }} presence={presence()} />
      <AvatarWithStatus presence={presence()} announce={announce()} classes={{ dot: "toolbar-dot" }}><span class="plain">N</span></AvatarWithStatus>
    </>
  ), host);
  try {
    const card = host.querySelector(".hx-person")!;
    expect(card.querySelector(".hx-avatar-status__dot")?.getAttribute("data-presence")).toBe("online");
    expect(card.querySelector(".hx-avatar-status__text")?.textContent).toBe("online");
    expect(card.querySelector(".hx-avatar-status__text")?.closest("[aria-hidden]")).toBeNull();
    expect(host.querySelector(".toolbar-dot")?.getAttribute("aria-hidden")).toBe("true");
    setPresence("connecting");
    expect(host.querySelectorAll(".hx-avatar-status__text")[1]?.textContent).toBe("connecting");
    setAnnounce(false);
    expect(host.querySelectorAll(".hx-avatar-status__text")).toHaveLength(1);
    setPresence(undefined);
    expect(host.querySelector(".hx-avatar-status")).toBeNull();
    expect(host.querySelector(".plain")?.textContent).toBe("N");
  } finally {
    dispose();
  }
});

it("labels how long a status is set for, and nothing when it never clears", () => {
  const now = Date.UTC(2024, 0, 10, 9);
  const label = (clearAt?: number) => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => now}>
        <HxPersonAbout person={{ status: { text: "out", ...(clearAt === undefined ? {} : { clearAt }) } }} />
      </UiI18nProvider>
    ), host);
    const text = host.querySelector(".hx-person-about__clears")?.textContent?.replace(/[\u2068\u2069]/gu, "");
    dispose();
    return text;
  };
  expect(label(now + 3_600_000)).toBe("for 1 hour");
  expect(label(now + 6 * 3_600_000)).toBe("today");
  expect(label(now + 3 * 86_400_000)).toBe("this week");
  expect(label(now + 30 * 86_400_000)).toBe("until february 9");
  expect(label()).toBeUndefined();
});
