// @vitest-environment jsdom
import { createRoot, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PeerKey } from "../../../identity/index.js";
import { ciphertextFromSealed, type PeerChatOptions } from "../../../peer/chat.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { createNotificationControls } from "../../../sounds/sounds.js";
import { useNotificationContext } from "./notification-context.js";
import { SocialPanel } from "./social-panel.jsx";
import { navigate, type SocialPanelRoute } from "./route.js";
import { WorkspaceLayout } from "./workspace-layout.jsx";

describe("notification viewing context", () => {
  it("reports focus, visibility and thread changes without retaining a closed thread", async () => {
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const setContext = vi.fn();
    const [thread, setThread] = createSignal<string | undefined>("one");
    const [hostFocused, setHostFocused] = createSignal<boolean>();
    let dispose = () => {};
    createRoot(stop => {
      dispose = stop;
      useNotificationContext({
        list: vi.fn(), subscribe: vi.fn(), markRead: vi.fn(), markAllRead: vi.fn(),
        policy: vi.fn(), setPolicy: vi.fn(), setContext,
      }, thread, hostFocused);
    });
    try {
      await vi.waitFor(() => expect(setContext).toHaveBeenLastCalledWith({ focused: true, thread: "one" }));
      window.dispatchEvent(new Event("blur"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "one" });
      setThread("two");
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "two" });
      window.dispatchEvent(new Event("focus"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: true, thread: "two" });
      setHostFocused(true);
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "two" });
      setThread(undefined);
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: undefined });
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: true, thread: undefined });
      setHostFocused(false);
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: undefined });
      dispose();
      expect(setContext).toHaveBeenLastCalledWith({ focused: false });
      setContext.mockClear();
      window.dispatchEvent(new Event("focus"));
      expect(setContext).not.toHaveBeenCalled();
    } finally { dispose(); vi.restoreAllMocks(); }
  });

  it.each(["inline", "tab", "wide"] as const)("feeds the real %s thread and window focus into core notification policy", async mode => {
      const chatMode = mode === "inline" ? "inline" : "tab";
      let sender: PeerKey;
      const chat: PeerChatOptions = { seal: {
        seal: async () => [], acked: async () => [],
        open: async body => ({ chats: [{ sender, peer: sluggo.key, contentType: "haruspex:chat", body }], carry: [], taken: true }),
      } };
      const world = buildAddressWorld(["nancy", "sluggo"], undefined, undefined,
        name => name === "nancy" ? { chat } : {});
      const { nancy, sluggo } = world.peers;
      sender = sluggo.key;
      const show = vi.fn(), play = vi.fn();
      let focused = true;
      vi.spyOn(document, "hasFocus").mockImplementation(() => chatMode === "tab" || focused);
      const [shellFocused, setShellFocused] = createSignal(true);
      const controls = createNotificationControls({ show, sound: { play }, focused: () => focused });
      const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
      const host = document.body.appendChild(document.createElement("div"));
      let dispose = () => {};
      let sequence = 0;
      let thread: string;
      const receive = async () => {
        world.clock.advance(60_000);
        const n = ++sequence;
        const body = new TextEncoder().encode(JSON.stringify({
          v: 2, kind: "text", nonce: n.toString(16).padStart(32, "0"), at: n, text: `private ${n}`,
        }));
        expect(await nancy.chat.receive(ciphertextFromSealed(body))).toEqual({ ok: true });
        await settleScenario(world.env);
      };
      try {
        await nancy.addFriend(sluggo.key);
        await settleScenario(world.env);
        await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
        await settleScenario(world.env);
        const opened = await nancy.chat.open(sluggo.key);
        if (!opened.ok) throw new Error(opened.detail);
        thread = opened.value;
        dispose = render(() => <WorkspaceLayout.Provider value={mode === "wide" ? { wide: () => true, pane: () => undefined } : undefined}>
          <SocialPanel peer={nancy} open chat={chatMode} route={route()} onRouteChange={setRoute}
            notifications={controls} notificationFocused={chatMode === "tab" ? shellFocused() : undefined} />
        </WorkspaceLayout.Provider>, host);
        await vi.waitFor(() => expect(host.querySelector(".hx-people-row--friend")).not.toBeNull());
        await vi.waitFor(() => expect(document.hasFocus()).toBe(true));
        await receive();
        expect(show).not.toHaveBeenCalled();
        expect(play).toHaveBeenCalledExactlyOnceWith("chatMessage");
        if (chatMode === "tab") setRoute(navigate({ kind: "chat-message", id: thread }));
        else host.querySelector<HTMLButtonElement>(".hx-people-row--friend [data-row-trigger]")!.click();
        await vi.waitFor(() => expect(host.querySelector(".hx-chat-thread")).not.toBeNull());
        await vi.waitFor(async () => expect((await nancy.chat.threads())[0].unread).toBe(0));
        play.mockClear();
        await receive();
        expect(show).not.toHaveBeenCalled();
        expect(play).not.toHaveBeenCalled();
        expect((await nancy.chat.threads())[0].unread).toBe(0);

        focused = false;
        setShellFocused(false);
        window.dispatchEvent(new Event("blur"));
        await settleScenario(world.env);
        await receive();
        expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          kind: "chat-message", target: { kind: "chat-message", id: thread },
          body: { key: "inbox-notification-open" },
        }));
        expect(play).toHaveBeenCalledExactlyOnceWith("chatMessage");
        expect((await nancy.chat.threads())[0].unread).toBe(1);

        focused = true;
        setShellFocused(true);
        window.dispatchEvent(new Event("focus"));
        await vi.waitFor(async () => expect((await nancy.chat.threads())[0].unread).toBe(0));
        // use the actual thread menu, not a separate UI-only mute flag.
        const menu = host.querySelector<HTMLButtonElement>('[data-screen-header] button[title][aria-haspopup]')!;
        menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        const mute = await vi.waitFor(() => {
          const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === "mute chat");
          expect(item).toBeDefined();
          return item!;
        });
        mute.focus();
        mute.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await vi.waitFor(async () => expect((await nancy.chat.threads())[0].muted).toBe(true));
        focused = false;
        setShellFocused(false);
        window.dispatchEvent(new Event("blur"));
        await settleScenario(world.env);
        await receive();
        expect(show).toHaveBeenCalledOnce();
        expect(play).toHaveBeenCalledOnce();
        expect((await nancy.chat.threads())[0].unread).toBe(1);
        await vi.waitFor(() => expect(host.textContent).toContain("muted"));
      } finally {
        dispose();
        host.remove();
        vi.restoreAllMocks();
        await Promise.all(Object.values(world.peers).map(peer => peer.close()));
      }
    });
});
