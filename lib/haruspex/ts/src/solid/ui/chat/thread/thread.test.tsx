// @vitest-environment jsdom

import { batch, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ChatMessageList } from "./message-list.jsx";
import { ChatThread, type ChatThreadKey, type ChatThreadValues } from "./thread.jsx";
import type { ChatMessage, ChatMessageDay } from "../types.js";

const at = (minutes: number) => Date.UTC(2026, 1, 13, 18, minutes);
const from = (id: string, minutes: number, readers?: ChatMessage["readers"]): ChatMessage => ({
  id, direction: "theirs", sender: "sluggo", authorId: "sluggo", sentAt: at(minutes), text: `text ${id}`, timeLabel: `6:0${minutes} pm`, readers,
});
const mine = (id: string, minutes: number): ChatMessage => ({ id, direction: "own", authorId: "nancy", sentAt: at(minutes), text: `text ${id}`, timeLabel: `6:0${minutes} pm` });
const day = (messages: ChatMessage[]): ChatMessageDay[] => [{ date: "2026-02-13", label: "february 13", messages }];
const translate = (key: ChatThreadKey, values?: ChatThreadValues) => (values?.count ? `${key} ${values.count}` : key);
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe("chat thread", () => {
  it("shows the avatar and name only on the first message of a run and hands rows to the host", () => {
    const onMessagePointer = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <ChatMessageList
        groups={day([from("a", 0, [{ id: "nancy", name: "nancy" }]), from("b", 1), mine("c", 2), mine("d", 3)])}
        translate={key => key}
        renderExtras={message => <i data-extra-for={message.id} />}
        onMessagePointer={onMessagePointer}
      />
    ), host);
    try {
      const rows = Array.from(host.querySelectorAll<HTMLElement>("[data-message-id]"));
      expect(rows.map(row => [row.dataset.messageId, row.dataset.continued ?? "first"])).toEqual([
        ["a", "first"], ["b", "true"], ["c", "first"], ["d", "true"],
      ]);
      for (const row of rows) {
        const first = row.dataset.continued === undefined;
        expect(row.querySelector(".hx-chat-messages__gutter .hx-avatar") !== null).toBe(first);
        expect(row.querySelector(".hx-chat-messages__sender") !== null).toBe(first);
        expect(row.querySelector(".hx-chat-messages__gutter-time") !== null).toBe(!first);
        expect(row.querySelector(`[data-extra-for="${row.dataset.messageId}"]`)).not.toBeNull();
      }
      expect(rows[0].querySelector(".hx-chat-messages__readers [aria-label]")?.getAttribute("aria-label")).toBe("nancy");
      rows[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect(onMessagePointer).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }), rows[1], expect.any(MouseEvent));
    } finally {
      dispose();
      host.remove();
    }
  });

  it("draws the new line after the marker, reports reading at the bottom and collapses the line", async () => {
    const onReadUpTo = vi.fn();
    const onLoadOlder = vi.fn();
    const host = document.createElement("div");
    const dispose = render(() => (
      <ChatThread
        conversationId="sluggo"
        groups={day([from("a", 0), mine("b", 1), from("c", 2), from("d", 3)])}
        translate={translate}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={onLoadOlder}
        lastReadId="a"
        onReadUpTo={onReadUpTo}
        unreadDismissMs={0}
      />
    ), host);
    try {
      const unread = host.querySelector(".hx-chat-messages__unread");
      expect(unread?.textContent).toBe("unread");
      expect((unread?.nextElementSibling as HTMLElement).dataset.messageId).toBe("c");
      expect((unread?.nextElementSibling as HTMLElement).dataset.continued).toBeUndefined();
      expect(host.querySelector('[data-edge="start"]')?.textContent).toBe("start");
      await flush();
      expect(onReadUpTo).toHaveBeenCalledExactlyOnceWith("d");
      expect(onLoadOlder).not.toHaveBeenCalled();
      await flush();
      expect(host.querySelector(".hx-chat-messages__unread")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("pages older history near the top, counts arrivals while scrolled up and saves the position per conversation", async () => {
    const [groups, setGroups] = createSignal(day([from("a", 0), from("b", 1)]));
    const [loading, setLoading] = createSignal(false);
    const [hasOlder, setHasOlder] = createSignal(true);
    const onLoadOlder = vi.fn(() => setLoading(true));
    const onScrollPositionChange = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <ChatThread
        conversationId="sluggo"
        groups={groups()}
        translate={translate}
        hasOlder={hasOlder()}
        loadingOlder={loading()}
        onLoadOlder={onLoadOlder}
        onScrollPositionChange={onScrollPositionChange}
      />
    ), host);
    try {
      await flush();
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-edge="older"]')?.textContent).toBe("loading-older");
      batch(() => {
        setGroups(day([from("z", 0), from("a", 0), from("b", 1)]));
        setHasOlder(false);
        setLoading(false);
      });
      await flush();
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-edge="start"]')?.textContent).toBe("start");

      const viewport = host.querySelector<HTMLElement>('[role="region"]')!;
      Object.defineProperties(viewport, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 200, configurable: true } });
      viewport.scrollTop = 900;
      viewport.dispatchEvent(new Event("scroll"));
      expect(onScrollPositionChange).toHaveBeenLastCalledWith("sluggo", 900);
      setGroups(day([from("z", 0), from("a", 0), from("b", 1), from("c", 2), from("d", 3)]));
      const jump = host.querySelector<HTMLButtonElement>(".hx-chat-thread__jump")!;
      expect(jump.textContent).toBe("jump-to-latest 2");
      jump.click();
      expect(viewport.scrollTop).toBe(2000);
      expect(host.querySelector(".hx-chat-thread__jump")).toBeNull();
    } finally {
      dispose();
      host.remove();
    }
  });
});
