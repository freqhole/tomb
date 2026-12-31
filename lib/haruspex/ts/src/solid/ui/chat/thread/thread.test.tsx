// @vitest-environment jsdom

import { batch, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultUiTranslator } from "../../../../i18n/index.js";
import { CHAT_CONTENT_TYPE, type ChatEvent, type ChatThreadView, type PeerChat, type StoredChatMessage } from "../../../../peer/chat.js";
import { cast } from "../../../../testing/peer/cast.js";
import { buildWorld } from "../../../../testing/peer/world.js";
import { stubListLayout, type ListLayout } from "../../list/test-layout.js";
import { PeerChatThread } from "../peer-chat.jsx";
import { ChatMessageList } from "./message-list.jsx";
import { ChatThread } from "./thread.jsx";
import type { ChatMessage, ChatMessageDay, ChatMessageStatus } from "../types.js";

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
  it("uses the current self name and avatar in both message list and thread", async () => {
    const [self, setSelf] = createSignal({
      id: "nancy", name: "nancy", initials: "N", tone: "pink" as const, description: "",
      picture: "data:image/png;base64,AAAA",
    });
    const groups = day([mine("a", 0), mine("b", 1)]);
    const { host } = mount(() => (
      <>
        <ChatMessageList groups={groups} self={self()} />
        <ChatThread conversationId="self" groups={groups} self={self()} hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} />
      </>
    ));
    await settle();
    expect(Array.from(host.querySelectorAll(".hx-chat-messages__sender"), node => node.textContent)).toEqual(["nancy", "nancy"]);
    expect(host.querySelectorAll('.hx-chat-messages__gutter img[src="data:image/png;base64,AAAA"]')).toHaveLength(2);
    setSelf({ ...self(), name: "renamed", initials: "R", picture: "" });
    expect(Array.from(host.querySelectorAll(".hx-chat-messages__sender"), node => node.textContent)).toEqual(["renamed", "renamed"]);
    expect(host.querySelectorAll('.hx-chat-messages__hidden-sender')).toHaveLength(2);
    expect(Array.from(host.querySelectorAll(".hx-chat-messages__hidden-sender"), node => node.textContent)).toEqual(["renamed", "renamed"]);
    expect(host.querySelectorAll('.hx-chat-messages__gutter [data-glyph="R"]')).toHaveLength(2);
  });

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
      expect(rows[0].querySelector(".hx-chat-messages__readers [aria-label]")?.getAttribute("aria-label")).toBe("read by \u2068nancy\u2069");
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
    expect(host.querySelector(".hx-chat-messages__unread")?.getAttribute("data-dismissed")).toBe("true");
  });

  it("shows friendship lines as quiet notes that are never reported read or given actions", async () => {
    const onReadUpTo = vi.fn();
    const notice = (id: string, minutes: number, kind: "ended" | "again"): ChatMessage => ({ ...mine(id, minutes), notice: kind });
    const { host } = mount(() => (
      <ChatThread
        conversationId="sluggo"
        groups={day([from("a", 0), notice("n1", 1, "ended"), notice("n2", 2, "again"), from("c", 3), notice("n3", 4, "ended")])}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={vi.fn()}
        onReadUpTo={onReadUpTo}
      />
    ));
    expect(Array.from(host.querySelectorAll('[role="note"]')).map(note => note.textContent?.trim()))
      .toEqual(["you're no longer friends", "you're friends again", "you're no longer friends"]);
    expect(host.querySelector('[data-message-id="n1"]')).toBeNull();
    expect(host.querySelector<HTMLElement>('[data-message-id="c"]')?.dataset.continued).toBeUndefined();
    await settle();
    expect(onReadUpTo).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("keeps the new line for catching up: none for a single unread message or for live arrivals", async () => {
    const [groups, setGroups] = createSignal(day([...many(30), from("x", 1)]));
    const thread = mount(() => (
      <ChatThread conversationId="sluggo" groups={groups()} hasOlder={false} loadingOlder={false} onLoadOlder={() => {}} lastReadId="m29" />
    ));
    await settle();
    expect(thread.host.querySelector(".hx-chat-messages__unread")).toBeNull();
    thread.layout.scrollTo(thread.viewport, 20);
    setGroups(day([...many(30), from("x", 1), from("y", 2), from("z", 3)]));
    await settle();
    expect(thread.host.querySelector(".hx-chat-messages__unread")).toBeNull();
    expect(thread.host.querySelector(".hx-thread-list__jump")?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("2 new messages");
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

describe("chat message actions", () => {
  const rightClick = (target: Element) => {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
    target.dispatchEvent(event);
    return event;
  };
  const menuLabels = () => Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent?.trim());
  const select = (item: Element) => item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const closeMenu = () => document.querySelector('[role="menu"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const actions = () => ({ onReply: vi.fn(), onCopy: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn() });

  it.each(["mouse", "touch"])("opens more on the first %s press without WebKit moving focus to the row", async pointerType => {
    const { host } = mount(() => <ChatMessageList groups={day([mine("own", 0)])} actions={actions()} />);
    const row = host.querySelector<HTMLElement>("[data-message-id]")!;
    const button = row.querySelector<HTMLButtonElement>('button[aria-haspopup="true"]')!;
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(down, "pointerType", { value: pointerType });
    button.dispatchEvent(down);
    if (pointerType === "mouse" && !down.defaultPrevented) row.focus();
    button.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    button.click();
    await settle();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(menuLabels()).toEqual(["reply", "copy text", "edit", "delete"]);
  });

  it("opens one menu per row on right click: edit and delete for everyone on own messages, none on tombstones or past the edit cap", async () => {
    const handlers = actions();
    const groups = day([
      mine("own", 0),
      from("theirs", 1),
      { ...mine("capped", 2), edited: { count: 10 } },
      { ...mine("gone", 3), deleted: true },
    ]);
    const { host } = mount(() => <ChatMessageList groups={groups} actions={handlers} />);
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
    expect(row("gone").dataset.actions).toBeUndefined();
    expect(row("gone").textContent).toContain("deleted");
    expect(rightClick(row("gone")).defaultPrevented).toBe(false);
    expect(row("capped").querySelector(".hx-chat-messages__edited")).not.toBeNull();

    expect(rightClick(row("own")).defaultPrevented).toBe(true);
    await settle();
    expect(menuLabels()).toEqual(["reply", "copy text", "edit", "delete"]);
    closeMenu();
    await settle();
    rightClick(row("theirs"));
    await settle();
    expect(menuLabels()).toEqual(["reply", "copy text", "delete"]);
    closeMenu();
    await settle();
    rightClick(row("capped"));
    await settle();
    expect(menuLabels()).toEqual(["reply", "copy text", "delete"]);
    select(document.querySelectorAll('[role="menuitem"]')[1]);
    expect(handlers.onCopy).toHaveBeenCalledWith(groups[0].messages[2]);
  });

  it("asks before deleting, with for everyone only on own messages, and returns focus on cancel", async () => {
    const handlers = actions();
    const groups = day([mine("own", 0), from("theirs", 1)]);
    const { host } = mount(() => <ChatMessageList groups={groups} actions={handlers} />);
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
    const remove = async (id: string) => {
      rightClick(row(id));
      await settle();
      select(Array.from(document.querySelectorAll('[role="menuitem"]')).at(-1)!);
      await settle();
      return row(id).querySelector<HTMLElement>(".hx-chat-messages__confirm")!;
    };
    const buttons = (confirm: HTMLElement) => Array.from(confirm.querySelectorAll("button"));

    let confirm = await remove("own");
    expect(confirm.querySelectorAll("p")).toHaveLength(1);
    expect(buttons(confirm).map(button => button.textContent)).toEqual(["cancel", "delete for everyone", "delete for me"]);
    expect(document.activeElement).toBe(buttons(confirm)[0]);
    confirm.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(row("own").querySelector(".hx-chat-messages__confirm")).toBeNull();
    expect(document.activeElement).toBe(row("own"));

    confirm = await remove("own");
    buttons(confirm)[1].click();
    expect(handlers.onDelete).toHaveBeenLastCalledWith(groups[0].messages[0], "everyone");

    confirm = await remove("theirs");
    expect(buttons(confirm).map(button => button.textContent)).toEqual(["cancel", "delete for me"]);
    buttons(confirm)[1].click();
    expect(handlers.onDelete).toHaveBeenLastCalledWith(groups[0].messages[1], "me");
  });

  it("uses the peer facade for reply, edit and both deletion scopes", async () => {
    const base = buildWorld(["nancy"]).peers.nancy;
    try {
      const sluggo = { id: cast.sluggo.key, name: "sluggo", initials: "S", tone: "violet" as const, description: "" };
      const snapshot = await base.snapshot();
      const thread: ChatThreadView = { id: "thread", members: [sluggo], createdAt: at(0), lastActivityAt: at(1), unread: 0, muted: false };
      const theirs: StoredChatMessage = { id: "theirs", text: "question", author: sluggo.id, threadId: thread.id, sentAt: at(0), contentType: CHAT_CONTENT_TYPE };
      let mine: StoredChatMessage = { ...theirs, id: "mine", text: "original", author: base.key, sentAt: at(1) };
      let incoming = theirs;
      const edit = vi.fn<PeerChat["edit"]>().mockRejectedValueOnce(new Error("private failure"))
        .mockImplementation(async (_thread, _message, text) => {
          mine = { ...mine, text, edited: { at: at(2), count: 1 } };
          return { ok: true };
        });
      const remove = vi.fn<PeerChat["remove"]>(async () => {
        mine = { ...mine, text: "", edited: undefined, deleted: { at: at(3), scope: "everyone" } };
        return { ok: true };
      });
      const hide = vi.fn<PeerChat["hide"]>(async () => {
        incoming = { ...theirs, text: "", deleted: { at: at(4), scope: "me" } };
        return { ok: true };
      });
      let reply: StoredChatMessage[] = [];
      const send = vi.fn<PeerChat["send"]>(async (threadId, { text, replyTo }) => {
        reply = [{ ...mine, id: "reply", threadId, text, sentAt: at(2), reply: { to: replyTo!, state: "held" } }];
        return { ok: true, value: "reply" };
      });
      const peer = { ...base, chat: {
        ...base.chat, edit, remove, hide, send,
        messages: () => ({ before: async () => ({ items: [...reply, mine, incoming] }), after: async () => ({ items: [] }) }),
        markRead: async () => ({ ok: true as const }),
      } };
      const { host } = mount(() => <PeerChatThread peer={peer} thread={thread} snapshot={{
        ...snapshot, friends: { groups: [{ id: "friends", heading: "", friends: [{ person: sluggo, presence: "online" }] }] },
        chat: { ...snapshot.chat, sealStatus: "ready", sealed: [{ peer: sluggo.id, state: "ready", devices: [], suite: "test", classicalOnly: false }] },
      }}>{(body, composer) => <>{body}{composer}</>}</PeerChatThread>);
      const row = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
      const choose = async (id: string, label: string) => {
        await vi.waitFor(() => expect(row(id)).not.toBeNull());
        rightClick(row(id));
        await settle();
        select(Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent?.trim() === label)!);
      };
      const field = host.querySelector("textarea")!;
      const submit = (text: string) => {
        field.value = text;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      };
      await choose("theirs", "reply");
      submit("answer");
      await vi.waitFor(() => expect(field.value).toBe(""));
      expect(send).toHaveBeenCalledExactlyOnceWith(thread.id, { text: "answer", replyTo: "theirs" });
      await vi.waitFor(() => expect(row("reply")?.querySelector("button.hx-chat-quote")?.textContent).toContain("question"));

      await choose("mine", "edit");
      submit("replacement");
      await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not apply the change"));
      expect(field.value).toBe("replacement");
      expect(host.querySelector('[data-kind="edit"]')).not.toBeNull();
      submit("replacement");
      await vi.waitFor(() => expect(row("mine").querySelector(".hx-chat-messages__edited")).not.toBeNull());
      expect(edit).toHaveBeenLastCalledWith(thread.id, "mine", "replacement");

      await choose("mine", "delete");
      row("mine").querySelectorAll<HTMLButtonElement>(".hx-chat-messages__confirm button")[1].click();
      await vi.waitFor(() => expect(row("mine").dataset.deleted).toBe("true"));
      expect(remove).toHaveBeenCalledExactlyOnceWith(thread.id, "mine");

      await choose("theirs", "delete");
      row("theirs").querySelectorAll<HTMLButtonElement>(".hx-chat-messages__confirm button")[1].click();
      await vi.waitFor(() => expect(row("theirs")).toBeNull());
      expect(hide).toHaveBeenCalledExactlyOnceWith(thread.id, "theirs");
    } finally {
      await base.close();
    }
  });

  it("opens the menu on a touch hold over a reaction chip without toggling the reaction", async () => {
    const onReact = vi.fn();
    const onUnreact = vi.fn();
    const groups = day([{ ...from("a", 0), reactions: [{ key: "+1", count: 1, mine: true, senders: ["nancy"] }] }]);
    const { host } = mount(() => <ChatMessageList groups={groups} actions={actions()} showReactions onReact={onReact} onUnreact={onUnreact} />);
    const chip = host.querySelector<HTMLButtonElement>(".hx-chat-reactions__chip")!;
    const touch = (type: string) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20 });
      Object.defineProperty(event, "pointerType", { value: "touch" });
      chip.dispatchEvent(event);
    };
    touch("pointerdown");
    await new Promise(resolve => setTimeout(resolve, 550));
    touch("pointerup");
    chip.click();
    await settle();
    expect(menuLabels()).toEqual(["reply", "copy text", "delete"]);
    expect(onUnreact).not.toHaveBeenCalled();
    closeMenu();
    await settle();
    chip.click();
    expect(onUnreact).toHaveBeenCalledWith("a", "+1");
  });

  it("shows the sent or delivered check only on the newest own message and fades it, keeping failed and pending", () => {
    vi.useFakeTimers();
    try {
      const status = (id: string, value: ChatMessageStatus): ChatMessage => ({ id, direction: "own", authorId: "nancy", sentAt: at(0), text: `text ${id}`, timeLabel: "6:00 pm", status: value });
      const { host } = mount(() => <ChatMessageList groups={day([status("a", "failed"), status("b", "delivered"), status("c", "pending"), status("d", "sent")])} />);
      const mark = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"] [data-status]`);
      expect(mark("a")?.dataset.status).toBe("failed");
      expect(mark("b")).toBeNull();
      expect(mark("c")?.dataset.status).toBe("pending");
      expect(mark("d")?.dataset.settled).toBeUndefined();
      vi.advanceTimersByTime(5000);
      expect(mark("d")?.dataset.settled).toBe("true");
      expect(mark("a")?.dataset.settled).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the relays holding a message on the same line as its receipts until the host clears them", () => {
    const relays = [{ id: "freqhole", name: "freqhole" }, { id: "skein", name: "skein" }];
    const held = { id: "a", direction: "own", text: "held", timeLabel: "10:00", status: "sent", heldBy: relays } as const;
    const [groups, setGroups] = createSignal<ChatMessageDay[]>(day([held]));
    const { host } = mount(() => <ChatMessageList groups={groups()} />);
    expect(host.querySelector('[data-receipt="held"] [role="img"]')?.getAttribute("aria-label")).toBe(defaultUiTranslator("chat-held-by", { name: "freqhole, skein" }));
    setGroups(day([{ ...held, deliveredTo: [{ id: "irma", name: "irma" }] }]));
    const line = host.querySelectorAll(".hx-chat-messages__readers");
    expect(line).toHaveLength(1);
    expect(line[0].getAttribute("data-receipt")).toBe("delivered");
    expect(line[0].querySelector(".hx-chat-messages__held")).not.toBeNull();
    setGroups(day([{ ...held, heldBy: undefined, deliveredTo: [{ id: "irma", name: "irma" }] }]));
    expect(host.querySelector(".hx-chat-messages__held")).toBeNull();
  });

  it("projects live relay, delivered and direct read states without claiming a group read", async () => {
    const base = buildWorld(["nancy"]).peers.nancy;
    try {
      const sluggo = { id: cast.sluggo.key, name: "sluggo", initials: "S", tone: "violet" as const, description: "" };
      const [thread, setThread] = createSignal<ChatThreadView>({
        id: "thread", members: [sluggo], createdAt: at(0), lastActivityAt: at(2), unread: 0, muted: false,
      });
      const snapshot = await base.snapshot();
      await base.apps.register({ id: "relay", name: "record club" });
      const sent = (id: string, minute: number): StoredChatMessage => ({
        id, threadId: "thread", contentType: CHAT_CONTENT_TYPE, author: cast.nancy.key, sentAt: at(minute), text: id, status: "sent",
      });
      let latest: StoredChatMessage = { ...sent("b", 2), heldBy: ["relay"] };
      let notify!: (event: ChatEvent) => void;
      const peer = {
        ...base,
        chat: {
          ...base.chat,
          messages: () => ({ before: async () => ({ items: [latest, sent("a", 1)] }), after: async () => ({ items: [] }) }),
          markRead: async () => ({ ok: true as const }),
          subscribe: (listener: (event: ChatEvent) => void) => { notify = listener; return () => {}; },
        },
      };
      const { host } = mount(() => <PeerChatThread peer={peer} thread={thread()} snapshot={snapshot}>{body => body}</PeerChatThread>);
      const status = () => host.querySelector<HTMLElement>('[data-message-id="b"] [data-status]')?.dataset.status;
      const held = () => host.querySelector('[data-receipt="held"] [role="img"]')?.getAttribute("aria-label");
      await vi.waitFor(() => expect(held()).toBe(defaultUiTranslator("chat-held-by", { name: "record club" })));
      expect(status()).toBe("sent");

      const change = (message: StoredChatMessage) => {
        latest = message;
        notify({ type: "chat.changed", thread: thread().id, message: latest.id });
      };
      change({ ...sent("b", 2), status: "delivered" });
      await vi.waitFor(() => expect(status()).toBe("delivered"));
      expect(held()).toBeUndefined();
      expect(host.querySelector('[data-receipt="read"]')).toBeNull();

      // a newer read cursor beats a stale held acknowledgement in the history page.
      change({ ...sent("b", 2), heldBy: ["relay"] });
      const readBy = { [sluggo.id]: { id: "b", at: at(2) } };
      setThread({ ...thread(), readBy });
      await vi.waitFor(() => expect(host.querySelector('[data-message-id="b"] [data-receipt="read"]')?.textContent)
        .toContain(defaultUiTranslator("chat-read-by", { name: sluggo.name })));
      expect(status()).toBe("delivered");
      expect(held()).toBeUndefined();
      expect(host.querySelectorAll('[data-receipt="read"]')).toHaveLength(1);

      change({ ...sent("b", 2), status: "read" });
      setThread({ ...thread(), members: [sluggo, { ...sluggo, id: cast.irma.key, name: "irma" }], readBy });
      await vi.waitFor(() => expect(status()).toBe("delivered"));
      expect(host.querySelector('[data-receipt="read"]')).toBeNull();
    } finally {
      await base.close();
    }
  });

  it("jumps from a loaded quote to the quoted message, and shows missing quotes as text", async () => {
    const groups = day([
      from("a", 0),
      { ...mine("b", 1), reply: { id: "a", sender: "sluggo", text: "text a" } },
      { ...mine("c", 2), reply: { id: "old", state: "missing" } },
    ]);
    const { host } = mount(() => <ChatMessageList groups={groups} />);
    const jump = host.querySelector<HTMLButtonElement>('[data-message-id="b"] button.hx-chat-quote')!;
    jump.click();
    await settle();
    const target = host.querySelector<HTMLElement>('[data-message-id="a"]')!;
    expect(target.dataset.flash).toBe("true");
    expect(document.activeElement).toBe(target);
    expect(host.querySelector('[data-message-id="c"] button.hx-chat-quote')).toBeNull();
    expect(host.querySelector('[data-message-id="c"] .hx-chat-quote')?.getAttribute("data-state")).toBe("missing");
  });
});
