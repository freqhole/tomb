// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer, type ChatComposerState } from "./composer/composer.jsx";
import { ChatConversationHeader } from "./conversation-header.jsx";
import { ChatMessageList, type ChatMessageDay } from "./thread/message-list.jsx";
import { UiI18nProvider } from "../i18n/context.jsx";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { setLogSink } from "../../../log.js";
import { cast } from "../../../testing/peer/cast.js";
import { buildWorld } from "../../../testing/peer/world.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { PeerChatThread, type PeerChatBinding } from "./peer-chat.jsx";
import type { ChatResult, ChatThreadView } from "../../../peer/chat.js";

describe("chat previews", () => {
  it("shows supplied days in order and only describes delivery for own messages", () => {
    const [groups, setGroups] = createSignal<readonly ChatMessageDay[]>([]);
    const host = document.createElement("div");
    const dispose = render(() => (
      <>
        <ChatConversationHeader name="sluggo" presence="nearby" />
        <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}>
          <ChatMessageList groups={groups()} />
        </UiI18nProvider>
      </>
    ), host);
    try {
      expect(host.querySelector("header [data-presence]")?.textContent).toBe("nearby");
      expect(host.querySelector("section")?.textContent).toContain("no messages yet");
      setGroups([
        {
          date: "2026-02-12", label: "first day", messages: [
            { id: "1", direction: "theirs", sender: "sluggo", text: "hello", timeLabel: "10:00" },
            { id: "2", direction: "own", text: "hi", timeLabel: "10:01", status: "delivered" },
          ],
        },
        {
          date: "2026-02-13", label: "second day", messages: [
            { id: "3", direction: "own", text: "how are you?", timeLabel: "10:00", status: "failed" },
            { id: "4", direction: "own", text: "can you hear me?", timeLabel: "10:01", status: "pending" },
            { id: "5", direction: "own", text: "anyone there?", timeLabel: "10:02", status: "delivered" },
          ],
        },
      ]);
      expect(Array.from(host.querySelectorAll<HTMLTimeElement>(".hx-chat-messages__day-label time"), time => [time.dateTime, time.textContent])).toEqual([
        ["2026-02-12", "february 12"], ["2026-02-13", "february 13"],
      ]);
      expect(host.querySelector('[data-direction="theirs"]')?.textContent).toContain("sluggo");
      expect(host.querySelector('[data-direction="theirs"] [data-status]')).toBeNull();
      const delivered = host.querySelector('[data-direction="own"] [data-status="delivered"]');
      expect(delivered?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(delivered?.querySelector(".hx-chat-messages__status-label")?.textContent).toBe("delivered");
      expect(delivered?.getAttribute("title")).toBe("delivered");
      expect(Array.from(host.querySelectorAll('[data-direction="own"] [data-status]'), status => status.textContent)).toEqual([
        "could not send", "queued", "delivered",
      ]);
      const ownTimes = Array.from(host.querySelectorAll<HTMLTimeElement>('[data-direction="own"] time'), time => time.textContent);
      expect(ownTimes).toEqual(["10:01", "10:00", "10:01", "10:02"]);
    } finally {
      dispose();
    }
  });

  it("guards blank and sending submissions, and passes an offline draft to the host without clearing it", () => {
    const [draft, setDraft] = createSignal(" \n");
    const [state, setState] = createSignal<ChatComposerState>("ready");
    const onDraftChange = vi.fn(setDraft);
    const onSend = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <ChatComposer draft={draft()} state={state()} onDraftChange={onDraftChange} onSend={onSend} />
    ), host);
    try {
      const textarea = host.querySelector("textarea")!;
      const button = host.querySelector("button")!;
      const submit = () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(button.disabled).toBe(true);
      submit();
      textarea.value = " hi ";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      expect(onDraftChange).toHaveBeenCalledWith(" hi ");
      expect(button.disabled).toBe(false);
      setState("sending");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("sending message");
      expect(textarea.readOnly).toBe(true);
      expect(button.disabled).toBe(true);
      submit();
      expect(onSend).not.toHaveBeenCalled();
      setState("offline");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("offline · outgoing messages will be queued");
      expect(button.textContent).toBe("queue message");
      expect(button.disabled).toBe(false);
      submit();
      expect(onSend).toHaveBeenCalledExactlyOnceWith(" hi ");
      expect(textarea.value).toBe(" hi ");
    } finally {
      dispose();
      host.remove();
    }
  });

  it.each([true, false])("uses the snapshot thread if present (%s) and shows a safe refusal", async (hasThread) => {
    const world = buildWorld(["nancy"]);
    const original = world.peers.nancy;
    const base = await original.snapshot();
    const person: PersonView = { id: cast.sluggo.key, name: "sluggo", initials: "S", tone: "violet", description: "" };
    const snapshot: PeerChatBinding["snapshot"] = {
      ...base, connection: "online",
      friends: { groups: [{ id: "friends", heading: "friends", friends: [{ person, presence: "online" }] }] },
      chat: { ...base.chat, sealStatus: "ready",
        sealed: [{ peer: cast.sluggo.key, state: "ready", devices: [], suite: "test", classicalOnly: false }] },
    };
    const send = vi.fn(async (): Promise<ChatResult<string>> => ({
      ok: false, reason: "stale_thread", detail: "private secret",
    }));
    const open = vi.fn(async (): Promise<ChatResult<string>> => ({ ok: true, value: "derived" }));
    const peer: PeerChatBinding["peer"] = {
      key: original.key, subscribe: original.subscribe, chat: { ...original.chat, send, open },
    };
    const thread: ChatThreadView = {
      id: "thread", members: [person], createdAt: 0, lastActivityAt: 0, unread: 0, muted: false,
    };
    const lines: string[] = [];
    setLogSink((_level, line) => lines.push(line));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => <PeerChatThread peer={peer} snapshot={snapshot} friend={person} thread={hasThread ? thread : undefined}>
      {(body, composer) => <>{body}{composer}</>}
    </PeerChatThread>, host);
    try {
      const input = host.querySelector("textarea")!;
      input.value = "private draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("this conversation is stale"));
      if (hasThread) expect(open).not.toHaveBeenCalled();
      else expect(open).toHaveBeenCalledExactlyOnceWith(person.id);
      expect(send).toHaveBeenCalledExactlyOnceWith(hasThread ? thread.id : "derived", { text: "private draft" });
      expect(input.value).toBe("private draft");
      expect(host.textContent).not.toContain("private secret");
      expect(lines.join(" ")).not.toContain("private");
      expect(lines).toContain('[hx solid.chat.peer.action-refused] chat action refused {"reason":"stale_thread"}');
    } finally {
      dispose();
      host.remove();
      setLogSink(undefined);
      await original.close();
    }
  });
});
