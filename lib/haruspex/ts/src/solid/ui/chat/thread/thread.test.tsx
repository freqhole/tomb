// @vitest-environment jsdom

import { batch, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubListLayout, type ListLayout } from "../../list/test-layout.js";
import { ChatMessageList } from "./message-list.jsx";
import { ChatThread } from "./thread.jsx";
import type { ChatMessage, ChatMessageDay } from "../types.js";

const at = (minutes: number) => Date.UTC(2026, 1, 13, 18, minutes);
const from = (id: string, minutes: number, readers?: ChatMessage["readers"]): ChatMessage => ({
  id, direction: "theirs", sender: "sluggo", authorId: "sluggo", sentAt: at(minutes), text: `text ${id}`, timeLabel: `6:0${minutes} pm`, readers,
});
const mine = (id: string, minutes: number): ChatMessage => ({ id, direction: "own", authorId: "nancy", sentAt: at(minutes), text: `text ${id}`, timeLabel: `6:0${minutes} pm` });
const day = (messages: ChatMessage[]): ChatMessageDay[] => [{ date: "2026-02-13", label: "february 13", messages }];
const settle = async () => {
  for (let frame = 0; frame < 5; frame++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
};
const many = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => from(`m${offset + index}`, 0));

let layout: ListLayout | undefined;
let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  layout?.restore();
  layout = undefined;
  document.body.innerHTML = "";
});

function mount(view: () => ReturnType<typeof ChatThread>) {
  layout = stubListLayout({ viewportHeight: 400, edgeHeight: 36, rowHeight: () => 50 });
  const host = document.createElement("div");
  document.body.appendChild(host);
  cleanup = render(view, host);
  const viewport = host.querySelector<HTMLElement>("[data-list-viewport]")!;
  const atEnd = () => viewport.scrollTop >= viewport.scrollHeight - 400 - 1;
  return { host, viewport, atEnd, layout };
}

describe("chat thread", () => {
  it("shows the avatar and name only on the first message of a run and hands rows to the host", () => {
    const onMessagePointer = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <ChatMessageList
        groups={day([from("a", 0, [{ id: "nancy", name: "nancy" }]), from("b", 1), mine("c", 2), mine("d", 3)])}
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

  it("draws the new line after the marker, opens at it, reports reading at the bottom and collapses the line", async () => {
    const onReadUpTo = vi.fn();
    const onLoadOlder = vi.fn();
    const { host, atEnd } = mount(() => (
      <ChatThread
        conversationId="sluggo"
        groups={day([from("a", 0), mine("b", 1), from("c", 2), from("d", 3)])}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={onLoadOlder}
        lastReadId="a"
        onReadUpTo={onReadUpTo}
        unreadDismissMs={0}
      />
    ));
    const unread = host.querySelector(".hx-chat-messages__unread");
    expect(unread?.textContent).toBe("new");
    expect((unread?.nextElementSibling as HTMLElement).dataset.messageId).toBe("c");
    expect((unread?.nextElementSibling as HTMLElement).dataset.continued).toBeUndefined();
    expect(host.querySelector('[data-edge="start"]')?.textContent).toBe("this is the start of the conversation");
    await settle();
    expect(atEnd()).toBe(true);
    expect(onReadUpTo).toHaveBeenCalledExactlyOnceWith("d");
    expect(onLoadOlder).not.toHaveBeenCalled();
    await settle();
    expect(host.querySelector(".hx-chat-messages__unread")).toBeNull();
  });

  it("opens a long thread with the new line at the top, or at the saved position", async () => {
    const groups = day([...many(150), from("x", 1), ...many(20, 200)]);
    const thread = mount(() => (
      <ChatThread conversationId="sluggo" groups={groups} hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} lastReadId="m149" />
    ));
    await settle();
    const row = thread.host.querySelector<HTMLElement>('[data-message-id="x"]')!.closest<HTMLElement>("[data-index]")!;
    expect(row.querySelector(".hx-chat-messages__unread")).not.toBeNull();
    expect(Number(/translateY\((-?[\d.]+)px\)/.exec(row.style.transform)![1]) + 36).toBe(thread.viewport.scrollTop);
    cleanup?.();
    layout?.restore();

    const saved = mount(() => (
      <ChatThread conversationId="sluggo" groups={day(many(60))} hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} savedScrollTop={700} />
    ));
    await settle();
    expect(saved.viewport.scrollTop).toBe(700);
  });

  it("pages older history near the top, counts arrivals while scrolled up and saves the position per conversation", async () => {
    const [groups, setGroups] = createSignal(day(many(30, 100)));
    const [loading, setLoading] = createSignal(false);
    const [hasOlder, setHasOlder] = createSignal(true);
    const onLoadOlder = vi.fn(() => setLoading(true));
    const onScrollPositionChange = vi.fn();
    const thread = mount(() => (
      <ChatThread
        conversationId="sluggo"
        groups={groups()}
        hasOlder={hasOlder()}
        loadingOlder={loading()}
        onLoadOlder={onLoadOlder}
        onScrollPositionChange={onScrollPositionChange}
      />
    ));
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(onLoadOlder).not.toHaveBeenCalled();
    thread.layout.scrollTo(thread.viewport, 20);
    expect(onScrollPositionChange).toHaveBeenLastCalledWith("sluggo", 20);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(thread.host.querySelector('[data-edge="loading"] [data-hxp="loading"]')).not.toBeNull());
    batch(() => {
      setGroups(day([...many(50, 50), ...many(30, 100)]));
      setLoading(false);
      setHasOlder(false);
    });
    await settle();
    // 50 rows of 50px went in above: the reader still sees the same messages.
    expect(thread.viewport.scrollTop).toBe(20 + 50 * 50);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(thread.host.querySelector('[data-edge="start"]')?.textContent).toBe("this is the start of the conversation");

    setGroups(day([...many(50, 50), ...many(30, 100), from("c", 2), from("d", 3)]));
    await settle();
    expect(thread.viewport.scrollTop).toBe(20 + 50 * 50);
    const jump = thread.host.querySelector<HTMLButtonElement>(".hx-thread-list__jump")!;
    expect(jump.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("2 new messages");
    jump.click();
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.host.querySelector(".hx-thread-list__jump")).toBeNull();

    thread.layout.scrollTo(thread.viewport, 100);
    setGroups(day([...many(50, 50), ...many(30, 100), from("c", 2), from("d", 3), mine("e", 4)]));
    await settle();
    expect(thread.atEnd()).toBe(true);
  });

  it("keeps a row and its host extras mounted when the host passes a new object for the same message", async () => {
    const [groups, setGroups] = createSignal(day([from("a", 0), mine("b", 1)]));
    const mounts: Record<string, number> = {};
    const { host } = mount(() => (
      <ChatThread
        conversationId="extras"
        groups={groups()}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        renderExtras={message => {
          mounts[message.id] = (mounts[message.id] ?? 0) + 1;
          return <i data-extra-for={message.id}>{message.reactions?.length ?? 0}</i>;
        }}
      />
    ));
    await settle();
    const extra = () => host.querySelector('[data-extra-for="b"]');
    const before = extra();
    expect(before?.textContent).toBe("0");

    setGroups(day([from("a", 0), { id: "b", direction: "own", authorId: "nancy", sentAt: at(1), text: "text b", timeLabel: "6:01 pm", status: "delivered", reactions: [{ key: "+1", count: 1, mine: false, senders: ["sluggo"] }] }]));
    await settle();
    expect(mounts).toEqual({ a: 1, b: 1 });
    expect(extra()).toBe(before);
    expect(extra()?.textContent).toBe("1");
    expect(host.querySelector('[data-message-id="b"] [data-status="delivered"]')).not.toBeNull();
  });

  it("renders a window of a 10,000 message thread", async () => {
    const started = performance.now();
    const thread = mount(() => (
      <ChatThread conversationId="sluggo" groups={day(many(10_000))} hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} />
    ));
    await settle();
    expect(thread.atEnd()).toBe(true);
    expect(thread.host.querySelectorAll("[data-message-id]").length).toBeLessThan(40);
    expect(thread.host.querySelector('[data-message-id="m9999"]')).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
