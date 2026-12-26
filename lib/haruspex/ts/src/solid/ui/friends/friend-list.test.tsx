// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { FriendList } from "./friends-mixed.jsx";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => vi.unstubAllGlobals());

const NOW = Date.UTC(2025, 5, 15, 12);
const friend = (name: string, presence: FriendView["presence"], extra: Partial<FriendView> = {}): FriendView => ({
  person: { id: name, name, initials: name[0]!.toUpperCase(), tone: "violet", description: "" },
  presence,
  ...extra,
});
const rollo = friend("rollo", "offline", { lastSeen: "yesterday", lastSeenAt: NOW - 2 * 3_600_000, tags: ["neighbors"] });
const sluggo = friend("sluggo", "online", { tags: ["record club", "neighbors"] });
const fritzi = friend("fritzi", "nearby", { alias: "fritz" });
const irma = friend("irma", "unknown");

function mount(model: FriendListViewModel, onOpen = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => (
    <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => NOW}>
      <FriendList model={model} onOpen={onOpen} />
    </UiI18nProvider>
  ), host);
  const names = () => Array.from(host.querySelectorAll<HTMLElement>('[role="listitem"]'), row =>
    row.querySelector('[data-accordion-title]')?.textContent ?? row.querySelector(".hx-people-row__name strong")?.textContent);
  const button = (selector: string, text: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(selector))
    .find(button => button.textContent?.startsWith(text))!;
  const search = (value: string) => {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = value;
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  return { host, names, section: (text: string) => button('[data-hx-pattern="accordion"] button', text),
    pill: (text: string) => button("button[aria-pressed]", text), search, dispose: () => { dispose(); host.remove(); } };
}

it("keeps only the held pill on, and a held pill's context menu does the same", () => {
  vi.useFakeTimers();
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [sluggo, fritzi] }] });
  try {
    list.pill("neighbors").click();
    list.pill("record club").click();
    expect(list.names()).toEqual(["neighbors", "sluggo"]);
    const hold = list.pill("record club");
    hold.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    vi.advanceTimersByTime(600);
    hold.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    hold.click();
    expect(list.pill("record club").getAttribute("aria-pressed")).toBe("true");
    expect(list.pill("neighbors").getAttribute("aria-pressed")).toBe("false");
    list.pill("neighbors").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(list.pill("neighbors").getAttribute("aria-pressed")).toBe("true");
    expect(list.pill("record club").getAttribute("aria-pressed")).toBe("false");
  } finally {
    list.dispose();
    vi.useRealTimers();
  }
});

it("lists each friend once, online first, then a collapsed offline section that remembers its state", () => {
  const model = { groups: [{ id: "a", heading: "a", friends: [rollo, sluggo] }, { id: "b", heading: "b", friends: [sluggo, fritzi, irma] }] };
  const list = mount(model);
  try {
    expect(list.names()).toEqual(["neighbors", "sluggo", "untagged", "fritzi", "offline"]);
    list.section("offline").click();
    expect(list.names().slice(-2)).toEqual(["irma", "rollo"]);
    // offline is a section, not a filter.
    expect(list.pill("offline")).toBeUndefined();
    expect(list.host.textContent).toContain("last seen \u20682 hours ago\u2069");
    expect(list.host.querySelector(".hx-friend-row__alias")?.textContent).toBe("(fritz)");
  } finally {
    list.dispose();
  }
});

it("keeps offline collapsed even when nobody is online, and shows the empty state without friends", () => {
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [rollo] }] });
  expect(list.names()).toHaveLength(1);
  expect(list.section("offline").getAttribute("aria-expanded")).toBe("false");
  list.dispose();
  const empty = mount({ groups: [{ id: "a", heading: "a", friends: [] }] });
  expect(empty.host.querySelector('[role="list"]')).toBeNull();
  expect(empty.host.textContent).toContain("no friends yet");
  expect(empty.host.querySelector('input[type="search"]')).toBeNull();
  empty.dispose();
});

it("only offers the offline and groups pills when they would show something", () => {
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [sluggo, fritzi] }] });
  const pills = () => Array.from(list.host.querySelectorAll("button[aria-pressed]"), pill => pill.textContent);
  expect(pills()).toEqual(["neighbors", "record club"]);
  list.dispose();
});

it("searches by name or alias, filters by tag chips and groups by first tag without duplicates", () => {
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [rollo, sluggo, fritzi, irma] }] });
  try {
    list.search("FRITZ");
    expect(list.names().slice(1)).toEqual(["fritzi"]);
    list.search("zzz");
    expect(list.host.textContent).toContain("no friends match");
    list.search("");
    list.pill("record club").click();
    expect(list.section("record club")).toBeDefined();
    expect(list.names().slice(1)).toEqual(["sluggo"]);
    const sluggoChips = Array.from(list.host.querySelectorAll(".hx-friend-row__chip"), chip => chip.textContent);
    expect(sluggoChips).toEqual(["neighbors"]);
    list.pill("neighbors").click();
    expect(list.section("neighbors")).toBeDefined();
    expect(list.names().filter(name => name === "sluggo")).toHaveLength(1);
    list.section("neighbors").click();
    expect(list.names()).not.toContain("sluggo");
  } finally {
    list.dispose();
  }
});

it("opens a friend from a click or from enter on the focused row", () => {
  const onOpen = vi.fn();
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [sluggo, fritzi] }] }, onOpen);
  try {
    const rows = list.host.querySelectorAll<HTMLElement>('[role="listitem"]:has([data-row-trigger])');
    expect(rows[0]!.querySelector("button")?.tabIndex).toBe(-1);
    rows[0]!.querySelector("button")!.click();
    rows[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onOpen.mock.calls).toEqual([["sluggo"], ["fritzi"]]);
  } finally {
    list.dispose();
  }
});
