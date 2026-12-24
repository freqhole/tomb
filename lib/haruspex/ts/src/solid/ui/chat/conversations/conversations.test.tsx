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
const sluggo: ChatConversation = { id: "sluggo", kind: "direct", name: "sluggo", presence: "online", lastMessage: "see you at six", lastActivityAt: NOW - 5 * 60_000, unread: 2 };
const club: ChatConversation = {
  id: "club", kind: "group", name: "record club", bio: "tapes on saturdays", lastMessage: "doors at six", lastActivityAt: NOW - 60_000,
  members: [{ id: "irma", name: "irma" }, { id: "oona", name: "oona" }, { id: "nancy", name: "nancy" }],
};
const fritzi: ChatConversation = { id: "fritzi", kind: "direct", name: "fritzi", presence: "offline" };

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = "";
});

function mount(view: () => ReturnType<typeof ChatConversationList>) {
  const host = document.createElement("div");
  document.body.append(host);
  cleanup = render(() => <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => NOW}>{view()}</UiI18nProvider>, host);
  return host;
}

const names = (host: HTMLElement) => Array.from(host.querySelectorAll('[role="listitem"] .hx-person__name'), name => name.textContent);
// fluent wraps placeables in isolation marks.
const text = (element: Element) => element.textContent?.replace(/[\u2068\u2069]/gu, "");

it("sorts by last activity with time, preview, presence and unread count, filters by search and opens a row", () => {
  const onOpen = vi.fn();
  const host = mount(() => <ChatConversationList conversations={[fritzi, sluggo, club]} onOpen={onOpen} />);
  expect(names(host)).toEqual(["record club", "sluggo", "fritzi"]);
  const row = host.querySelectorAll<HTMLButtonElement>('[role="listitem"] button')[1]!;
  expect(row.textContent).toContain("see you at six");
  expect(row.textContent).toContain("5 minutes ago");
  expect(text(row)).toContain("2 unread messages");
  expect(row.querySelector("[data-presence]")?.getAttribute("data-presence")).toBe("online");
  expect(row.tabIndex).toBe(-1);

  row.parentElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(onOpen).toHaveBeenCalledWith("sluggo");

  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = "doors";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(names(host)).toEqual(["record club"]);
  input.value = "nobody";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(host.textContent).toContain("no conversations match");
});

it("shows the empty state and reveals a long list in chunks", async () => {
  expect(mount(() => <ChatConversationList conversations={[]} onOpen={() => {}} />).textContent).toContain("no conversations yet");
  cleanup?.();
  const many = Array.from({ length: 30 }, (_, index): ChatConversation => ({ id: `p${index}`, kind: "direct", name: `person ${index}`, lastActivityAt: NOW - index }));
  const host = mount(() => <ChatConversationList conversations={many} onOpen={() => {}} chunk={10} />);
  expect(host.querySelectorAll('[role="listitem"]').length).toBeLessThan(30);
  await vi.waitFor(() => expect(host.querySelectorAll('[role="listitem"]')).toHaveLength(30));
});

it("puts only the name and presence dot beside the back control for a direct conversation", () => {
  const onBack = vi.fn();
  const host = mount(() => <ChatConversationView conversation={sluggo} onBack={onBack} composer={<form data-composer />}><div data-thread /></ChatConversationView>);
  const bar = host.querySelector(".hx-chat-view__bar")!;
  expect(bar.querySelectorAll("button")).toHaveLength(1);
  expect(bar.querySelector("h3")?.textContent).toBe("sluggoonline");
  expect(host.querySelector(".hx-chat-view__header")).toBeNull();
  const surface = host.querySelector(".hx-chat-view")!;
  expect(Array.from(surface.children, child => child.className)).toEqual(["hx-chat-view__bar", "hx-chat-view__thread", "hx-chat-view__composer"]);
  bar.querySelector<HTMLButtonElement>("button")!.click();
  expect(onBack).toHaveBeenCalledOnce();
});

it("shows a group header with the member count that opens the group card", () => {
  const [conversation, setConversation] = createSignal(club);
  const host = mount(() => <ChatConversationView conversation={conversation()} onBack={() => {}}><div data-thread /></ChatConversationView>);
  const header = host.querySelector<HTMLButtonElement>(".hx-chat-view__header")!;
  expect(text(header)).toBe("record club3 members");
  expect(header.getAttribute("aria-expanded")).toBe("false");
  header.click();
  expect(header.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(`#${header.getAttribute("aria-controls")}`)?.textContent).toContain("tapes on saturdays");
  setConversation({ ...club, members: [...club.members!, { id: "phil", name: "phil" }] });
  expect(text(header)).toBe("record club4 members");
});
