// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { defaultUiTranslator } from "../../../../i18n/index.js";
import { UiI18nProvider } from "../../i18n/context.jsx";
import type { ChatConversation } from "../types.js";
import { ChatConversationList } from "./conversation-list.jsx";
import { ChatConversationView } from "./conversation-view.jsx";

const NOW = Date.UTC(2026, 1, 13, 18);
const sluggo: ChatConversation = {
  id: "sluggo",
  kind: "direct",
  name: "sluggo",
  presence: "online",
  lastMessage: "see you at six",
  lastActivityAt: NOW - 5 * 60_000,
  unread: 2,
};
const club: ChatConversation = {
  id: "club",
  kind: "group",
  name: "record club",
  bio: "tapes on saturdays",
  lastMessage: "doors at six",
  lastActivityAt: NOW - 60_000,
  members: [
    { id: "irma", name: "irma" },
    { id: "oona", name: "oona" },
    { id: "nancy", name: "nancy" },
  ],
};
const fritzi: ChatConversation = {
  id: "fritzi",
  kind: "direct",
  name: "fritzi",
  presence: "offline",
};

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = "";
});

function mount(view: () => ReturnType<typeof ChatConversationList>) {
  const host = document.createElement("div");
  document.body.append(host);
  cleanup = render(
    () => (
      <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => NOW}>
        {view()}
      </UiI18nProvider>
    ),
    host,
  );
  return host;
}

const names = (host: HTMLElement) =>
  Array.from(
    host.querySelectorAll('[role="listitem"] .hx-chat-conversation__name'),
    (name) => name.textContent,
  );
// fluent wraps placeables in isolation marks.
const text = (element: Element) => element.textContent?.replace(/[\u2068\u2069]/gu, "");

it("sorts by last activity with time, preview, presence and unread count, filters by search and opens a row", () => {
  const onOpen = vi.fn();
  const host = mount(() => (
    <ChatConversationList conversations={[fritzi, sluggo, club]} onOpen={onOpen} />
  ));
  expect(names(host)).toEqual(["record club", "sluggo", "fritzi"]);
  const row = host.querySelectorAll<HTMLElement>('[role="listitem"]')[1]!;
  expect(row.textContent).toContain("see you at six");
  expect(row.textContent).toContain("5 minutes ago");
  expect(row.querySelector("[data-presence]")?.getAttribute("data-presence")).toBe("online");
  const trigger = row.querySelector<HTMLButtonElement>("button")!;
  expect(trigger.tabIndex).toBe(-1);
  expect(text(host.querySelector(`#${trigger.getAttribute("aria-labelledby")}`)!)).toContain(
    "2 unread messages",
  );

  row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onOpen).toHaveBeenCalledWith("sluggo");

  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = "doors";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(names(host)).toEqual(["record club"]);
  input.value = "nobody";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(host.textContent).toContain("no chats match");
  host.querySelector<HTMLButtonElement>('[data-hx-pattern="search"] button')!.click();
  expect(names(host)).toEqual(["record club", "sluggo", "fritzi"]);
  expect(input).toBe(document.activeElement);
});

it("shows the empty state and reveals a long list in chunks", async () => {
  expect(
    mount(() => <ChatConversationList conversations={[]} onOpen={() => {}} />).textContent,
  ).toContain("no chats yet");
  cleanup?.();
  const many = Array.from({ length: 30 }, (_, index): ChatConversation => ({
    id: `p${index}`,
    kind: "direct",
    name: `person ${index}`,
    lastActivityAt: NOW - index,
  }));
  const host = mount(() => (
    <ChatConversationList conversations={many} onOpen={() => {}} chunk={10} />
  ));
  expect(host.querySelectorAll('[role="listitem"]').length).toBeLessThan(30);
  await vi.waitFor(() => expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(30));
});

it("keeps the unread count beside a muted marker", () => {
  const host = mount(() => <ChatConversationList conversations={[{ ...sluggo, muted: true }]} onOpen={() => {}} />);
  const row = host.querySelector('[role="listitem"]')!;
  expect(row.textContent).toContain("muted");
  expect(text(row)).toContain("2 unread messages");
});

it("offers the new-chat action in the empty state and beside search, without replacing no-match", () => {
  const onNew = vi.fn();
  const empty = mount(() => <ChatConversationList conversations={[]} onOpen={() => {}} onNew={onNew} />);
  expect(empty.querySelector('input[type="search"]')).toBeNull();
  empty.querySelector<HTMLButtonElement>('[data-hxp="empty-state"] button')!.click();
  expect(onNew).toHaveBeenCalledOnce();
  cleanup?.();
  const host = mount(() => <ChatConversationList conversations={[sluggo]} onOpen={() => {}} onNew={onNew} />);
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "missing";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(host.textContent).toContain("no chats match");
  host.querySelector<HTMLButtonElement>('[data-search-action] button')!.click();
  expect(onNew).toHaveBeenCalledTimes(2);
});

it("opens the direct person's profile card beside the back control", () => {
  const onBack = vi.fn();
  const onOpenPerson = vi.fn();
  const host = mount(() => (
    <ChatConversationView conversation={sluggo} onBack={onBack} onOpenPerson={onOpenPerson} composer={<form data-composer />}>
      <div data-thread />
    </ChatConversationView>
  ));
  const bar = host.querySelector("[data-screen-header]")!;
  const person = bar.querySelector<HTMLButtonElement>('[data-hx-pattern="hover-trigger"]')!;
  expect(person.textContent).toContain("sluggo");
  person.click();
  document.querySelector<HTMLButtonElement>("[data-person-summary]")!.click();
  expect(onOpenPerson).toHaveBeenCalledWith(sluggo.id);
  expect(bar.querySelector('.hx-avatar-status__dot[data-presence="online"]')).not.toBeNull();
  expect(host.querySelector("[data-screen-body] [data-thread]")).not.toBeNull();
  expect(host.querySelector("[data-screen-body] + [data-composer]")).not.toBeNull();
  bar.querySelector<HTMLButtonElement>("button")!.click();
  expect(onBack).toHaveBeenCalledOnce();
});

it("shows a group header with the member count that opens the group card", () => {
  const [conversation, setConversation] = createSignal(club);
  const host = mount(() => (
    <ChatConversationView conversation={conversation()} onBack={() => {}}>
      <div data-thread />
    </ChatConversationView>
  ));
  const header = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(text(header)).toBe("3 members");
  expect(header.getAttribute("aria-expanded")).toBe("false");
  header.click();
  expect(header.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(`#${header.getAttribute("aria-controls")}`)?.textContent).toContain(
    "tapes on saturdays",
  );
  setConversation({ ...club, members: [...club.members!, { id: "phil", name: "phil" }] });
  expect(text(header)).toBe("4 members");
  header.click();
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain("tapes on saturdays");
});
