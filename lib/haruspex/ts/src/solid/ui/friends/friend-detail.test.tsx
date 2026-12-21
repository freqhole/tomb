// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { FriendDetail, type FriendDetailProps } from "./friend-detail.jsx";
import { FriendTagSection } from "./friend-tag-section.jsx";
import { FriendRow } from "./friend-row.jsx";

const sluggo: PersonView = { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" };

function detailProps(overrides: Partial<FriendDetailProps> = {}): FriendDetailProps {
  return {
    person: sluggo,
    presence: "online",
    shortId: "5a1d…5a1d",
    fullId: "ed25519-v1:5a1d",
    tags: ["neighbors"],
    availableTags: [],
    addedLabel: "added aug 2, 2026",
    addedAt: "2026-08-02",
    removeStep: "idle",
    onBack: vi.fn(),
    onAliasEdit: vi.fn(),
    onAliasDraftChange: vi.fn(),
    onAliasSave: vi.fn(),
    onAliasCancel: vi.fn(),
    onCopyId: vi.fn(),
    onAddTag: vi.fn(),
    onRemoveTag: vi.fn(),
    onCreateTag: vi.fn(),
    onRemove: vi.fn(),
    onRemoveConfirm: vi.fn(),
    onRemoveCancel: vi.fn(),
    translate: key => key,
    ...overrides,
  };
}

function mount(element: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const stop = render(element, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

function button(host: Element, text: string) {
  return Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === text);
}

describe("friend detail", () => {
  it("passes alias edits through callbacks", () => {
    const props = detailProps({ alias: "slug", aliasEditing: true, aliasDraft: "slug" });
    const { host, dispose } = mount(() => <FriendDetail {...props} />);
    try {
      const input = host.querySelector("input")!;
      expect(input.value).toBe("slug");
      input.value = "slugs";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(props.onAliasDraftChange).toHaveBeenCalledWith("slugs");
      button(host, "save")?.click();
      button(host, "cancel")?.click();
      expect(props.onAliasSave).toHaveBeenCalledOnce();
      expect(props.onAliasCancel).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it("adds, removes and creates tags through callbacks", () => {
    const props = detailProps({ tags: ["neighbors", "record club"], availableTags: ["swap meet"] });
    const { host, dispose } = mount(() => <FriendDetail {...props} />);
    try {
      host.querySelector<HTMLButtonElement>('[aria-label="remove-tag: record club"]')?.click();
      expect(props.onRemoveTag).toHaveBeenCalledWith("record club");
      const select = host.querySelector("select")!;
      select.value = "swap meet";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      expect(props.onAddTag).toHaveBeenCalledWith("swap meet");
      expect(select.value).toBe("");
      button(host, "+ new-tag")?.click();
      const input = host.querySelector<HTMLInputElement>('input[aria-label="new-tag"]')!;
      expect(input.maxLength).toBe(32);
      input.value = "  porch  ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      button(host, "save")?.click();
      expect(props.onCreateTag).toHaveBeenCalledWith("porch");
      expect(host.querySelector('input[aria-label="new-tag"]')).toBeNull();
      button(host, "+ new-tag")?.click();
      button(host, "save")?.click();
      expect(props.onCreateTag).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it("shows the empty copy and hides the add menu when there is nothing to add", () => {
    const { host, dispose } = mount(() => <FriendDetail {...detailProps({ tags: [], availableTags: [] })} />);
    try {
      expect(host.textContent).toContain("no-tags");
      expect(host.querySelector("select")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("walks the remove steps through callbacks", () => {
    const idle = detailProps();
    const confirming = detailProps({ removeStep: "confirming" });
    const removing = detailProps({ removeStep: "removing" });
    const a = mount(() => <FriendDetail {...idle} />);
    const b = mount(() => <FriendDetail {...confirming} />);
    const c = mount(() => <FriendDetail {...removing} />);
    try {
      button(a.host, "remove")?.click();
      expect(idle.onRemove).toHaveBeenCalledOnce();
      expect(b.host.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("remove-confirm-title");
      button(b.host, "remove-confirm")?.click();
      expect(confirming.onRemoveConfirm).toHaveBeenCalledOnce();
      expect(button(c.host, "removing")?.disabled).toBe(true);
    } finally {
      a.dispose();
      b.dispose();
      c.dispose();
    }
  });
});

describe("friend row and tag section", () => {
  it("shows the alias in italics beside the name, the marker, and selects by id", () => {
    const onSelect = vi.fn();
    const { host, dispose } = mount(() => (
      <FriendRow person={sluggo} presence="online" alias="slug" marker="relayed" onSelect={onSelect} translate={key => `localized ${key}`} />
    ));
    try {
      const alias = host.querySelector("strong + em");
      expect(alias?.textContent).toBe("(slug)");
      expect(host.querySelector(".hx-friend-row__marker")?.textContent).toBe("localized relayed");
      const row = host.querySelector("button")!;
      expect(row.getAttribute("aria-label")).toBe("localized open-details: sluggo");
      row.click();
      expect(onSelect).toHaveBeenCalledWith("sluggo");
    } finally {
      dispose();
    }
  });

  it("renders the heading, count and open state of a tag section", () => {
    const { host, dispose } = mount(() => (
      <FriendTagSection heading="neighbors" count={3} open tone="hub" onToggle={vi.fn()}><p>row</p></FriendTagSection>
    ));
    try {
      const details = host.querySelector("details")!;
      expect(details.open).toBe(true);
      expect(details.dataset.tone).toBe("hub");
      expect(host.querySelector("summary")?.textContent).toBe("neighbors(3)");
    } finally {
      dispose();
    }
  });
});
