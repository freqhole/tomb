// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { FriendContextMenu, type FriendContextMenuKey } from "./friend-context-menu.jsx";
import type { ChatReactionsTranslate } from "./reactions/reaction-picker.jsx";
import { ChatReactionRow } from "./reactions/reaction-row.jsx";
import { groupMessages } from "./thread/group-messages.js";
import { ChatMessageList } from "./thread/message-list.jsx";
import { ChatScrollArea, isNearBottom } from "./thread/scroll-area.jsx";
import type { ChatMessage, ChatReaction } from "./types.js";

const minute = 60_000;
const theirs = (id: string, sender: string, sentAt?: number, authorId?: string): ChatMessage =>
  ({ id, direction: "theirs", sender, authorId, sentAt, text: id, timeLabel: "now" });
const own = (id: string, sentAt?: number): ChatMessage => ({ id, direction: "own", sentAt, text: id, timeLabel: "now" });
const translateReactions: ChatReactionsTranslate = (key, values) => values ? `${key} ${values.reaction} ${values.count}` : key;

function mount(view: Parameters<typeof render>[0]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(view, host);
  return { host, dispose: () => { dispose(); host.remove(); } };
}

describe("groupMessages", () => {
  it("continues a run for the same author within the window and breaks it otherwise", () => {
    const flags = groupMessages([
      theirs("a", "sluggo", 0),
      theirs("b", "sluggo", 4 * minute),
      theirs("c", "sluggo", 9 * minute + 1),
      own("d", 10 * minute),
      own("e", 11 * minute),
      theirs("f", "sluggo", 12 * minute, "id-1"),
      theirs("g", "sluggo", 13 * minute, "id-2"),
      theirs("h", "sluggo"),
      theirs("i", "sluggo"),
    ]).map(entry => entry.continued);
    expect(flags).toEqual([false, true, false, false, true, false, false, false, false]);
  });

  it("uses the window prop, includes the boundary and turns off at zero or for out-of-order times", () => {
    const messages = [theirs("a", "nancy", 0), theirs("b", "nancy", 2 * minute), theirs("c", "nancy", minute)];
    expect(groupMessages(messages, 2 * minute).map(entry => entry.continued)).toEqual([false, true, false]);
    expect(groupMessages(messages, minute).map(entry => entry.continued)).toEqual([false, false, false]);
    expect(groupMessages(messages, 0).map(entry => entry.continued)).toEqual([false, false, false]);
  });
});

describe("isNearBottom", () => {
  it("compares the gap below the viewport with the threshold", () => {
    expect(isNearBottom({ scrollTop: 552, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 551, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
    expect(isNearBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 400 }, 100)).toBe(true);
  });
});

describe("chat message list grouping", () => {
  it("marks continued messages and skips their avatar while keeping old props working", () => {
    const { host, dispose } = mount(() => (
      <ChatMessageList
        groups={[{ date: "2026-02-12", label: "today", messages: [theirs("a", "sluggo", 0), theirs("b", "sluggo", minute)] }]}
        translate={key => key}
        avatar={message => <i data-avatar-for={message.id} />}
      />
    ));
    try {
      const items = host.querySelectorAll("li");
      expect(items[0].dataset.continued).toBeUndefined();
      expect(items[1].dataset.continued).toBe("true");
      expect(Array.from(host.querySelectorAll("[data-avatar-for]"), node => node.getAttribute("data-avatar-for"))).toEqual(["a"]);
      expect(items[1].textContent).toContain("sluggo");
      expect(host.querySelector(".hx-chat-reactions")).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("chat reactions", () => {
  it("toggles chips by whether the reader reacted and picks from host options with keyboard and escape", () => {
    const [reactions, setReactions] = createSignal<readonly ChatReaction[]>([
      { key: "+1", count: 2, mine: true },
      { key: "ha", count: 1, mine: false },
    ]);
    const onReact = vi.fn();
    const onUnreact = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatReactionRow
        messageId="m1"
        reactions={reactions()}
        options={[{ key: "+1" }, { key: "<3", label: "love" }, { key: "?" }]}
        translate={translateReactions}
        onReact={onReact}
        onUnreact={onUnreact}
      />
    ));
    try {
      const chips = host.querySelectorAll<HTMLButtonElement>(".hx-chat-reactions__chip");
      expect(chips[0].getAttribute("aria-pressed")).toBe("true");
      expect(chips[0].getAttribute("aria-label")).toBe("reaction-count +1 2");
      chips[0].click();
      expect(onUnreact).toHaveBeenCalledWith("m1", "+1");
      chips[1].click();
      expect(onReact).toHaveBeenCalledWith("m1", "ha");

      const add = host.querySelector<HTMLButtonElement>(".hx-chat-reactions__add")!;
      add.click();
      expect(add.getAttribute("aria-expanded")).toBe("true");
      const options = host.querySelectorAll<HTMLButtonElement>(".hx-chat-reaction-picker__option");
      expect(document.activeElement).toBe(options[0]);
      expect(options[0].getAttribute("aria-pressed")).toBe("true");
      expect(options[1].getAttribute("aria-label")).toBe("love");
      options[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(document.activeElement).toBe(options[1]);
      options[1].click();
      expect(onReact).toHaveBeenLastCalledWith("m1", "<3");
      expect(host.querySelector(".hx-chat-reaction-picker")).toBeNull();
      expect(document.activeElement).toBe(add);

      add.click();
      host.querySelector(".hx-chat-reaction-picker__option")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(host.querySelector(".hx-chat-reaction-picker")).toBeNull();

      setReactions([]);
      expect(host.querySelector(".hx-chat-reactions__chip")).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("chat scroll area", () => {
  it("follows new messages at the bottom and offers a jump button after the reader scrolls up", () => {
    const [count, setCount] = createSignal(3);
    const onJump = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatScrollArea itemCount={count()} translate={key => key} onJumpToLatest={onJump}>
        <p>history</p>
      </ChatScrollArea>
    ));
    try {
      const viewport = host.querySelector<HTMLDivElement>(".hx-chat-scroll__viewport")!;
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => 1000 });
      Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 400 });
      setCount(4);
      expect(viewport.scrollTop).toBe(1000);
      expect(host.querySelector(".hx-chat-scroll__jump")).toBeNull();

      viewport.scrollTop = 100;
      viewport.dispatchEvent(new Event("scroll"));
      setCount(5);
      expect(viewport.scrollTop).toBe(100);
      const jump = host.querySelector<HTMLButtonElement>(".hx-chat-scroll__jump")!;
      expect(jump.textContent).toBe("new-messages");
      jump.click();
      expect(viewport.scrollTop).toBe(1000);
      expect(onJump).toHaveBeenCalledOnce();
      expect(host.querySelector(".hx-chat-scroll__jump")).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("friend context menu", () => {
  it("focuses the first action, moves with arrows, closes on escape and calls the chosen action", async () => {
    const [open, setOpen] = createSignal(true);
    const onClose = vi.fn(() => setOpen(false));
    const onBlock = vi.fn();
    const onRemove = vi.fn();
    const { host, dispose } = mount(() => (
      <FriendContextMenu
        open={open()}
        friendId="sluggo"
        blocked
        translate={(key: FriendContextMenuKey) => key}
        onDm={vi.fn()}
        onBlock={onBlock}
        onRemove={onRemove}
        onClose={onClose}
      />
    ));
    try {
      await Promise.resolve();
      const items = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      expect(items().map(item => [item.textContent, item.disabled])).toEqual([
        ["dm", false], ["alias", true], ["unblock", false], ["remove", false],
      ]);
      expect(document.activeElement).toBe(items()[0]);
      const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      press("ArrowDown");
      expect(document.activeElement).toBe(items()[2]);
      press("ArrowUp");
      press("ArrowUp");
      expect(document.activeElement).toBe(items()[3]);
      press("Escape");
      expect(onClose).toHaveBeenCalledOnce();
      expect(host.querySelector('[role="menu"]')).toBeNull();

      setOpen(true);
      items()[2].click();
      expect(onBlock).toHaveBeenCalledWith("sluggo", false);
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  });
});
