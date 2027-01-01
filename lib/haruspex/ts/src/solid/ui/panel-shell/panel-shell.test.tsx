// @vitest-environment jsdom

import { createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { accentToHex } from "../../../state/accent-color.js";
import { avatarAccentStyle } from "../people/avatar-accent.js";
import { PanelPopover } from "./panel-popover.jsx";
import { PanelToolbar } from "./panel-toolbar.jsx";

const me: PersonView = { id: "nancy", name: "nancy", initials: "N", tone: "pink", description: "" };

function mountToolbar(requestCount: number, extra?: () => JSX.Element) {
  const host = document.createElement("div");
  const dispose = render(() => (
    <PanelToolbar
      me={me}
      presence="online"
      requestCount={requestCount}
      extra={extra?.()}
    />
  ), host);
  return { host, dispose };
}

describe("panel shell", () => {
  it("draws one avatar trigger and renders the extra slot when given", () => {
    const plain = mountToolbar(0);
    const withExtra = mountToolbar(0, () => <button type="button">notes</button>);
    try {
      expect(plain.host.querySelectorAll("button")).toHaveLength(1);
      expect(plain.host.querySelector(".hx-panel-toolbar__extra")).toBeNull();
      const buttons = withExtra.host.querySelectorAll("button");
      expect(Array.from(buttons).some(button => button.textContent === "notes")).toBe(true);
    } finally {
      plain.dispose();
      withExtra.dispose();
    }
  });

  it("hides the request badge at zero and caps it above 99", () => {
    const empty = mountToolbar(0);
    const many = mountToolbar(150);
    try {
      expect(empty.host.querySelector(".hx-panel-toolbar__badge")).toBeNull();
      expect(many.host.querySelector(".hx-panel-toolbar__badge")?.getAttribute("data-glyph")).toBe("99+");
    } finally {
      empty.dispose();
      many.dispose();
    }
  });

  it("updates and clears the trigger avatar accent", () => {
    const host = document.createElement("div");
    const [accent, setAccent] = createSignal<PersonView["accent"]>(0x123456);
    const dispose = render(() => <PanelToolbar me={{ ...me, accent: accent() }} presence="online" requestCount={0} />, host);
    try {
      const avatar = host.querySelector<HTMLElement>(".hx-panel-toolbar__avatar")!;
      expect(avatar.style.getPropertyValue("--hx-avatar-accent")).toBe(accentToHex(0x123456));
      expect(avatar.style.getPropertyValue("--hx-avatar-accent-text")).toBe("var(--hx-avatar-accent-light-text)");
      setAccent(accentToHex(0xcfb8ff));
      expect(avatar.style.getPropertyValue("--hx-avatar-accent")).toBe(accentToHex(0xcfb8ff));
      expect(avatar.style.getPropertyValue("--hx-avatar-accent-text")).toBe("var(--hx-avatar-accent-dark-text)");
      setAccent(null);
      expect(avatar.style.getPropertyValue("--hx-avatar-accent")).toBe("");
    } finally {
      dispose();
    }
  });

  it("shows a valid profile picture and falls back to initials when cleared or invalid", () => {
    const host = document.createElement("div");
    const first = "data:image/png;base64,AAAA";
    const second = "data:image/png;base64,AQID";
    const [picture, setPicture] = createSignal<PersonView["picture"]>();
    const dispose = render(() => <PanelToolbar me={{ ...me, avatar: first, picture: picture() }} presence="online" requestCount={0} />, host);
    try {
      const avatar = host.querySelector<HTMLElement>(".hx-panel-toolbar__avatar")!;
      expect(avatar.querySelector("img")?.getAttribute("src")).toBe(first);
      expect(avatar.hasAttribute("data-glyph")).toBe(false);
      setPicture(null);
      expect(avatar.querySelector("img")).toBeNull();
      expect(avatar.getAttribute("data-glyph")).toBe("N");
      setPicture("https://example.test/avatar.png");
      expect(avatar.querySelector("img")).toBeNull();
      setPicture(second);
      expect(avatar.querySelector("img")?.getAttribute("src")).toBe(second);
      avatar.querySelector("img")?.dispatchEvent(new Event("error"));
      expect(avatar.querySelector("img")).toBeNull();
      expect(avatar.getAttribute("data-glyph")).toBe("N");
      setPicture(first);
      expect(avatar.querySelector("img")?.getAttribute("src")).toBe(first);
    } finally {
      dispose();
    }
  });

  it("chooses an avatar initial color with AA contrast", () => {
    expect(avatarAccentStyle(accentToHex(0x123456))["--hx-avatar-accent-text"]).toBe("var(--hx-avatar-accent-light-text)");
    expect(avatarAccentStyle(accentToHex(0xcfb8ff))["--hx-avatar-accent-text"]).toBe("var(--hx-avatar-accent-dark-text)");
  });

  it("reports tab clicks and pins the primary action after the body", () => {
    const onSelect = vi.fn();
    const [selected, setSelected] = createSignal("friends");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <PanelPopover
        ariaLabel="panel"
        tabs={[{ id: "friends", label: "friends", count: 3 }, { id: "requests", label: "requests" }]}
        selected={selected()}
        onSelect={tab => { onSelect(tab); setSelected(tab); }}
        primaryAction={<button type="button">add friend</button>}
      >
        <p>body <input aria-label="draft" /></p>
      </PanelPopover>
    ), host);
    try {
      const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      const draft = host.querySelector("input")!;
      draft.value = "keep me";
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      tabs[1]?.click();
      expect(onSelect).toHaveBeenCalledWith("requests");
      const body = host.querySelector('[role="tabpanel"]');
      const action = host.querySelector(".hx-panel-popover__action");
      expect(body?.textContent?.trim()).toBe("body");
      expect(body?.querySelector("input")?.value).toBe("keep me");
      expect(action?.textContent).toBe("add friend");
      expect(body!.compareDocumentPosition(action!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      dispose();
      host.remove();
    }
  });
});
