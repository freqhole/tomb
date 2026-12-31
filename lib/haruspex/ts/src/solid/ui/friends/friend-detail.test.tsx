// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { FriendDetail, type FriendDetailProps } from "./friend-detail.jsx";
import { FriendRow } from "./friend-row.jsx";

const sluggo: PersonView = { id: "sluggo", name: "sluggo", initials: "S", tone: "violet", description: "music and good company" };

function detailProps(overrides: Partial<FriendDetailProps> = {}): FriendDetailProps {
  return {
    person: sluggo,
    presence: "online",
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
    onAddTag: vi.fn(),
    onRemoveTag: vi.fn(),
    onCreateTag: vi.fn(),
    onRemove: vi.fn(),
    onRemoveConfirm: vi.fn(),
    onRemoveCancel: vi.fn(),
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

  it("offers only an add alias button until an alias is set", () => {
    const props = detailProps();
    const { host, dispose } = mount(() => <FriendDetail {...props} />);
    try {
      expect(host.querySelector("dt")?.textContent).not.toBe("alias");
      host.querySelector<HTMLButtonElement>('[aria-label="add alias"]')?.click();
      expect(props.onAliasEdit).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
    const named = mount(() => <FriendDetail {...detailProps({ alias: "slug" })} />);
    try {
      expect(named.host.querySelector("dt")?.textContent).toBe("alias");
      expect(button(named.host, "edit")).toBeDefined();
    } finally {
      named.dispose();
    }
  });

  it("adds, removes and creates tags through callbacks", () => {
    const props = detailProps({ tags: ["neighbors", "record club"], availableTags: ["swap meet"] });
    const { host, dispose } = mount(() => <FriendDetail {...props} />);
    try {
      host.querySelector<HTMLButtonElement>('[aria-label="remove tag: \u2068record club\u2069"]')?.click();
      expect(props.onRemoveTag).toHaveBeenCalledWith("record club");
      expect(host.querySelector("select")).toBeNull();
      host.querySelector<HTMLButtonElement>('button[aria-label="add tag"]')?.click();
      const input = host.querySelector<HTMLInputElement>(".hx-friend-detail__tag-picker input")!;
      expect(input.maxLength).toBe(32);
      expect(input.placeholder).toBe("add tag");
      expect(host.querySelector('button[aria-label="add tag"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("shows no tags label and no add menu when there is nothing to add", () => {
    const { host, dispose } = mount(() => <FriendDetail {...detailProps({ tags: [], availableTags: [] })} />);
    try {
      expect(host.textContent).not.toMatch(/tags/);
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
      button(a.host, "remove friend")?.click();
      expect(idle.onRemove).toHaveBeenCalledOnce();
      expect(b.host.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("remove this friend?");
      const deleteChat = Array.from(b.host.querySelectorAll("label")).find(label => label.textContent?.includes("also delete our conversation"))
        ?.querySelector("input");
      expect(deleteChat?.checked).toBe(true);
      button(b.host, "yes, remove")?.click();
      expect(confirming.onRemoveConfirm).toHaveBeenLastCalledWith({ deleteChat: true, block: false });
      deleteChat?.click();
      button(b.host, "yes, remove")?.click();
      expect(confirming.onRemoveConfirm).toHaveBeenLastCalledWith({ deleteChat: false, block: false });
      expect(button(c.host, "removing")?.disabled).toBe(true);
    } finally {
      a.dispose();
      b.dispose();
      c.dispose();
    }
  });
});

describe("friend row", () => {
  it("shows the alias in italics beside the name, the marker, and selects by id", () => {
    const onSelect = vi.fn();
    const { host, dispose } = mount(() => (
      <FriendRow person={sluggo} presence="online" alias="slug" marker="relayed" onSelect={onSelect} />
    ));
    try {
      const alias = host.querySelector("strong + em");
      expect(alias?.textContent).toBe("(slug)");
      expect(host.querySelector(".hx-friend-row__marker")?.textContent).toBe("relayed");
      const row = host.querySelector("button")!;
      expect(row.title).toBe("open details: \u2068slug\u2069");
      expect(host.querySelector(".hx-avatar-status__dot")?.getAttribute("data-presence")).toBe("online");
      expect(host.querySelector(".hx-avatar-status__text")?.textContent).toBe("online");
      row.click();
      expect(onSelect).toHaveBeenCalledWith("sluggo");
    } finally {
      dispose();
    }
  });

  it("shows one secondary line: the status, else the bio, else last seen", () => {
    const secondary = (props: { status?: string; lastSeen?: string; description?: string }) => {
      const { host, dispose } = mount(() => (
        <FriendRow person={{ ...sluggo, description: props.description ?? "" }} presence="offline" status={props.status} lastSeen={props.lastSeen} onSelect={vi.fn()} />
      ));
      const text = Array.from(host.querySelectorAll(".hx-person__bio"), line => line.textContent);
      dispose();
      return text;
    };
    expect(secondary({ status: "out walking", description: "bio", lastSeen: "last seen today" })).toEqual(["out walking"]);
    expect(secondary({ description: "bio", lastSeen: "last seen today" })).toEqual(["bio"]);
    expect(secondary({ lastSeen: "last seen today" })).toEqual(["last seen today"]);
  });

  it("renders at most three chips with an overflow count per width step and names them all for screen readers", () => {
    const { host, dispose } = mount(() => (
      <FriendRow person={sluggo} presence="offline" tags={["neighbors", "record club"]} groups={["swap meet"]} apps={["chat", "music"]} onSelect={vi.fn()} />
    ));
    try {
      expect(Array.from(host.querySelectorAll(".hx-friend-row__chip"), chip => `${chip.getAttribute("data-kind")}:${chip.textContent}`))
        .toEqual(["tag:neighbors", "tag:record club", "group:swap meet"]);
      expect(Array.from(host.querySelectorAll(".hx-friend-row__more"), more => `${more.getAttribute("data-after")}:${more.textContent}`))
        .toEqual(["0:+5", "1:+4", "3:+2"]);
      expect(host.querySelector('.hx-friend-row__more[data-after="3"]')?.getAttribute("title")).toBe("chat, music");
      expect(host.querySelector(".hx-friend-row__chips")?.getAttribute("aria-hidden")).toBe("true");
      expect(host.querySelector(".hx-friend-row__summary")?.textContent)
        .toBe("tags: \u2068neighbors, record club\u2069; groups: \u2068swap meet\u2069; apps: \u2068chat, music\u2069");
    } finally {
      dispose();
    }
  });
});
