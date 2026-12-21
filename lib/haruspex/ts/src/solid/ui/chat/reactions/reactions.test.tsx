// @vitest-environment jsdom

import { createRoot, createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMessageReaction, type MessageReactionController } from "./message-reaction.js";
import { ChatReactionOverlay, ChatReactionTrigger, placeReactionOverlay } from "./reaction-overlay.jsx";
import type { ChatReactionsTranslate } from "./reaction-picker.jsx";
import { ChatReactionRow } from "./reaction-row.jsx";

const translate: ChatReactionsTranslate = (key, values) => values ? `${key} ${values.reaction} ${values.count}` : key;

function mount(view: Parameters<typeof render>[0]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(view, host);
  return { host, dispose: () => { dispose(); host.remove(); } };
}

const touch = (target: Element, x = 0, y = 0, currentTarget: Element = target) => ({
  target,
  currentTarget,
  touches: [{ clientX: x, clientY: y }],
  cancelable: true,
  preventDefault: vi.fn(),
}) as unknown as TouchEvent;

describe("createMessageReaction", () => {
  afterEach(() => vi.useRealTimers());

  const withController = (run: (controller: MessageReactionController) => void) =>
    createRoot(dispose => {
      try {
        run(createMessageReaction({ longPressMs: 400, moveTolerancePx: 10 }));
      } finally {
        dispose();
      }
    });

  it("opens after a held press on the row and cancels on movement, lift or typing targets", () => {
    vi.useFakeTimers();
    withController(reactions => {
      const row = document.createElement("div");
      const own = reactions.handlers("m1");

      own.onTouchStart(touch(row, 5, 5));
      vi.advanceTimersByTime(399);
      expect(reactions.active()).toBeNull();
      vi.advanceTimersByTime(1);
      expect(reactions.active()).toEqual({ messageId: "m1", anchor: row, trigger: undefined });
      const lift = touch(row);
      own.onTouchEnd(lift);
      expect(lift.preventDefault).toHaveBeenCalled();
      const menu = new Event("contextmenu", { cancelable: true });
      own.onContextMenu(menu);
      expect(menu.defaultPrevented).toBe(true);
      reactions.close();

      own.onTouchStart(touch(row, 5, 5));
      own.onTouchMove(touch(row, 5, 16));
      vi.advanceTimersByTime(1000);
      own.onTouchStart(touch(row, 5, 5));
      vi.advanceTimersByTime(300);
      const early = touch(row);
      own.onTouchEnd(early);
      vi.advanceTimersByTime(1000);
      expect(early.preventDefault).not.toHaveBeenCalled();
      expect(reactions.active()).toBeNull();

      const field = document.createElement("textarea");
      row.appendChild(field);
      own.onTouchStart(touch(field, 0, 0, row));
      vi.advanceTimersByTime(1000);
      expect(reactions.active()).toBeNull();
    });
  });

  it("finds the pressed row through data-message-id when spread on the thread", () => {
    vi.useFakeTimers();
    withController(reactions => {
      const thread = document.createElement("div");
      thread.innerHTML = `<p>day</p><div data-message-id="m7"><span>hello</span></div>`;
      const threadHandlers = reactions.handlers();
      threadHandlers.onTouchStart(touch(thread.querySelector("p")!, 0, 0, thread));
      vi.advanceTimersByTime(1000);
      expect(reactions.active()).toBeNull();
      threadHandlers.onTouchStart(touch(thread.querySelector("span")!, 0, 0, thread));
      vi.advanceTimersByTime(400);
      expect(reactions.activeMessageId()).toBe("m7");
      expect(reactions.active()?.anchor).toBe(thread.querySelector("[data-message-id]"));
    });
  });
});

describe("placeReactionOverlay", () => {
  const bounds = { top: 0, left: 0, right: 400, bottom: 600 };

  it("centers over the message bottom, drops below near the top and clamps at narrow widths", () => {
    expect(placeReactionOverlay({ top: 200, left: 100, right: 300, bottom: 260 }, { width: 100, height: 50 }, bounds))
      .toEqual({ top: 210, left: 150, maxWidth: 384, side: "over" });
    expect(placeReactionOverlay({ top: 0, left: 100, right: 300, bottom: 40 }, { width: 100, height: 50 }, bounds))
      .toMatchObject({ top: 44, side: "below" });
    expect(placeReactionOverlay({ top: 200, left: 0, right: 40, bottom: 260 }, { width: 100, height: 50 }, bounds).left).toBe(8);
    expect(placeReactionOverlay({ top: 200, left: 100, right: 120, bottom: 260 }, { width: 300, height: 50 }, { ...bounds, right: 200 }))
      .toMatchObject({ left: 8, maxWidth: 184 });
    expect(placeReactionOverlay({ top: 0, left: 100, right: 300, bottom: 40 }, { width: 100, height: 50 }, { ...bounds, bottom: 80 }).top).toBe(22);
  });
});

describe("chat reaction overlay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("offsets its fixed position by a transformed ancestor's origin", () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    const anchor = document.createElement("div");
    vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 400, 200, 50));
    const frame = document.createElement("div");
    frame.style.transform = "scale(1)";
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 600, 600));
    document.body.append(anchor, frame);
    const dispose = render(() => (
      <ChatReactionOverlay messageId="m1" anchor={anchor} quickOptions={[{ key: "+1" }]} translate={translate} onReact={vi.fn()} onClose={vi.fn()} />
    ), frame);
    const overlay = frame.querySelector<HTMLElement>(".hx-chat-reaction-overlay")!;
    const backdrop = frame.querySelector<HTMLElement>(".hx-chat-reaction-overlay__backdrop")!;
    // window placement is top 450 (zero-height overlay on the anchor bottom), left 200 (centered).
    expect(overlay.style.top).toBe("150px");
    expect(overlay.style.left).toBe("160px");
    expect(backdrop.style.top).toBe("-300px");
    expect(backdrop.style.left).toBe("-40px");
    dispose();
    anchor.remove();
    frame.remove();
  });

  it("reacts or unreacts from the quick bar, expands to the grid with a custom key, and closes with escape back to the trigger", () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    const [open, setOpen] = createSignal(false);
    const onReact = vi.fn();
    const onUnreact = vi.fn();
    const onClose = vi.fn(() => setOpen(false));
    let anchor: HTMLDivElement | undefined;
    let trigger: HTMLButtonElement | undefined;
    const { host, dispose } = mount(() => (
      <>
        <div ref={element => (anchor = element)} data-message-id="m1">
          <button ref={element => (trigger = element)} type="button" onClick={() => setOpen(true)}>react</button>
        </div>
        <Show when={open()}>
          <ChatReactionOverlay
            messageId="m1"
            anchor={anchor!}
            quickOptions={[{ key: "+1" }, { key: "<3", label: "love" }]}
            options={[{ key: "+1" }, { key: "<3", label: "love" }, { key: "?" }, { key: "!!" }]}
            selected={["<3"]}
            translate={translate}
            onReact={onReact}
            onUnreact={onUnreact}
            onClose={onClose}
          />
        </Show>
      </>
    ));
    const options = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-chat-reaction-picker__option"));
    const reopen = () => {
      trigger!.focus();
      trigger!.click();
    };
    try {
      reopen();
      expect(document.activeElement).toBe(options()[0]);
      expect(options()[1].getAttribute("aria-pressed")).toBe("true");
      options()[0].click();
      expect(onReact).toHaveBeenCalledWith("m1", "+1");
      expect(host.querySelector(".hx-chat-reaction-overlay")).toBeNull();
      expect(document.activeElement).toBe(trigger);

      reopen();
      options()[1].click();
      expect(onUnreact).toHaveBeenCalledWith("m1", "<3");

      reopen();
      host.querySelector<HTMLButtonElement>(".hx-chat-reaction-picker__more")!.click();
      expect(options().map(option => option.textContent)).toEqual(["+1", "<3", "?", "!!"]);
      expect(document.activeElement).toBe(options()[0]);
      host.querySelector<HTMLButtonElement>(".hx-chat-reaction-picker__custom")!.click();
      const input = host.querySelector<HTMLInputElement>(".hx-chat-reaction-picker__input")!;
      expect(document.activeElement).toBe(input);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(host.querySelector(".hx-chat-reaction-picker__custom"));
      host.querySelector<HTMLButtonElement>(".hx-chat-reaction-picker__custom")!.click();
      const typed = host.querySelector<HTMLInputElement>(".hx-chat-reaction-picker__input")!;
      typed.value = " ok ";
      typed.dispatchEvent(new Event("input", { bubbles: true }));
      typed.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(onReact).toHaveBeenLastCalledWith("m1", "ok");

      reopen();
      options()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(document.activeElement).toBe(options()[1]);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(host.querySelector(".hx-chat-reaction-overlay")).toBeNull();
      expect(document.activeElement).toBe(trigger);

      reopen();
      document.dispatchEvent(new Event("scroll"));
      expect(host.querySelector(".hx-chat-reaction-overlay")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("fades into renderFullPicker, keeps scrolls inside the overlay open and toggles the picked key", () => {
    vi.useFakeTimers();
    const [open, setOpen] = createSignal(true);
    const onReact = vi.fn();
    const onUnreact = vi.fn();
    const anchor = document.createElement("div");
    const { host, dispose } = mount(() => (
      <Show when={open()}>
        <ChatReactionOverlay
          messageId="m1"
          anchor={anchor}
          quickOptions={[{ key: "+1" }]}
          selected={["<3"]}
          renderFullPicker={api => (
            <div class="full">
              <button type="button" onClick={() => api.onPick("ok")}>ok</button>
              <button type="button" onClick={() => api.onPick("<3")}>love</button>
            </div>
          )}
          translate={translate}
          onReact={onReact}
          onUnreact={onUnreact}
          onClose={() => setOpen(false)}
        />
      </Show>
    ));
    const expand = () => {
      host.querySelector<HTMLButtonElement>(".hx-chat-reaction-picker__more")!.click();
      expect(host.querySelector(".full")).toBeNull();
      vi.advanceTimersByTime(120);
    };
    try {
      expand();
      const full = host.querySelector<HTMLElement>(".hx-chat-reaction-overlay__full")!;
      expect(document.activeElement).toBe(full);
      expect(host.querySelector(".hx-chat-reaction-picker__option")).toBeNull();
      full.querySelector(".full")!.dispatchEvent(new Event("scroll", { bubbles: true }));
      expect(host.querySelector(".full")).not.toBeNull();
      host.querySelector<HTMLButtonElement>(".full button")!.click();
      expect(onReact).toHaveBeenCalledWith("m1", "ok");
      expect(host.querySelector(".hx-chat-reaction-overlay")).toBeNull();

      setOpen(true);
      expand();
      host.querySelectorAll<HTMLButtonElement>(".full button")[1].click();
      expect(onUnreact).toHaveBeenCalledWith("m1", "<3");
    } finally {
      dispose();
    }
  });

  it("hands the message row and the button to the host from the trigger and the chip row", () => {
    const onOpen = vi.fn();
    const onReact = vi.fn();
    const onUnreact = vi.fn();
    const { host, dispose } = mount(() => (
      <div data-message-id="m2">
        <ChatReactionTrigger messageId="m2" translate={translate} onOpen={onOpen} />
        <ChatReactionRow
          messageId="m2"
          reactions={[{ key: "+1", count: 2, mine: true, senders: ["nancy", "sluggo"] }, { key: "ha", count: 1, mine: false }]}
          translate={translate}
          onReact={onReact}
          onUnreact={onUnreact}
          onOpenPicker={onOpen}
        />
      </div>
    ));
    try {
      const row = host.querySelector<HTMLElement>("[data-message-id]")!;
      const trigger = host.querySelector<HTMLButtonElement>(".hx-chat-reaction-trigger")!;
      trigger.click();
      expect(onOpen).toHaveBeenLastCalledWith("m2", row, trigger);
      const add = host.querySelector<HTMLButtonElement>(".hx-chat-reactions__add")!;
      add.click();
      expect(onOpen).toHaveBeenLastCalledWith("m2", row, add);
      expect(host.querySelector(".hx-chat-reaction-picker")).toBeNull();

      const chips = host.querySelectorAll<HTMLButtonElement>(".hx-chat-reactions__chip");
      expect(chips[0].title).toBe("nancy, sluggo");
      chips[0].click();
      chips[1].click();
      expect(onUnreact).toHaveBeenCalledWith("m2", "+1");
      expect(onReact).toHaveBeenCalledWith("m2", "ha");
    } finally {
      dispose();
    }
  });
});
