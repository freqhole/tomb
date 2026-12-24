// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { FriendList } from "./friend-list.jsx";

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
    row.querySelector(".hx-collapsible__toggle")?.textContent ?? row.querySelector(".hx-person__name")?.textContent);
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(button => button.textContent?.startsWith(text))!;
  const search = (value: string) => {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = value;
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  return { host, names, button, search, dispose: () => { dispose(); host.remove(); } };
}

it("lists each friend once, online first, then a collapsed offline section that remembers its state", () => {
  const model = { groups: [{ id: "a", heading: "a", friends: [rollo, sluggo] }, { id: "b", heading: "b", friends: [sluggo, fritzi, irma] }] };
  const list = mount(model);
  try {
    expect(list.names()).toEqual(["fritzi", "sluggo", "offline(2)"]);
    list.button("offline").click();
    expect(list.names()).toEqual(["fritzi", "sluggo", "offline(2)", "irma", "rollo"]);
    expect(list.host.textContent).toContain("last seen \u20682 hours ago\u2069");
    expect(list.host.querySelector(".hx-friend-row__alias")?.textContent).toBe("(fritz)");
  } finally {
    list.dispose();
  }
});

it("opens everyone offline by default when nobody is online, and shows the empty state without friends", () => {
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [rollo] }] });
  expect(list.names()).toEqual(["offline(1)", "rollo"]);
  list.dispose();
  const empty = mount({ groups: [{ id: "a", heading: "a", friends: [] }] });
  expect(empty.host.querySelector('[role="list"]')).toBeNull();
  expect(empty.host.textContent).toContain("no friends yet");
  empty.dispose();
});

it("searches by name or alias, filters by tag chips and groups by first tag without duplicates", () => {
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [rollo, sluggo, fritzi, irma] }] });
  try {
    list.search("FRITZ");
    expect(list.names()).toEqual(["fritzi"]);
    list.search("zzz");
    expect(list.host.textContent).toContain("no friends match");
    list.search("");
    list.button("neighbors").click();
    expect(list.names()).toEqual(["sluggo", "offline(1)", "rollo"]);
    list.button("neighbors").click();
    list.button("group by tag").click();
    expect(list.names()).toEqual(["neighbors(2)", "sluggo", "rollo", "untagged(2)", "fritzi", "irma"]);
    const sluggoChips = Array.from(list.host.querySelectorAll('[role="listitem"]')[1]!.querySelectorAll(".hx-friend-row__chip"), chip => chip.textContent);
    expect(sluggoChips).toEqual(["record club"]);
    list.button("neighbors(2)").click();
    expect(list.names()).toEqual(["neighbors(2)", "untagged(2)", "fritzi", "irma"]);
  } finally {
    list.dispose();
  }
});

it("opens a friend from a click or from enter on the focused row", () => {
  const onOpen = vi.fn();
  const list = mount({ groups: [{ id: "a", heading: "a", friends: [sluggo, fritzi] }] }, onOpen);
  try {
    const rows = list.host.querySelectorAll<HTMLElement>('[role="listitem"]');
    expect(rows[0]!.querySelector("button")?.tabIndex).toBe(-1);
    rows[0]!.querySelector("button")!.click();
    rows[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onOpen.mock.calls).toEqual([["fritzi"], ["sluggo"]]);
  } finally {
    list.dispose();
  }
});
