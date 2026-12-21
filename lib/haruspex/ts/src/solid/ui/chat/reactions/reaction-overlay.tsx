import { createSignal, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import type { ChatReactionOption } from "../types.js";
import { ChatReactionPicker, type ChatReactionsTranslate } from "./reaction-picker.jsx";

export interface ChatReactionOverlayRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface ChatReactionOverlayPlacement {
  top: number;
  left: number;
  maxWidth: number;
  side: "over" | "below";
}

const EDGE_GAP_PX = 8;
const BELOW_GAP_PX = 4;

// the overlay sits centered on the message with its bottom edge on the message's bottom edge, drops
// below the message when that would cross the top, and is clamped inside the bounds.
export function placeReactionOverlay(
  anchor: ChatReactionOverlayRect,
  size: { width: number; height: number },
  bounds: ChatReactionOverlayRect,
): ChatReactionOverlayPlacement {
  const maxWidth = Math.max(0, bounds.right - bounds.left - 2 * EDGE_GAP_PX);
  const width = Math.min(size.width, maxWidth);
  const centered = (anchor.left + anchor.right) / 2 - width / 2;
  const left = Math.max(bounds.left + EDGE_GAP_PX, Math.min(centered, bounds.right - EDGE_GAP_PX - width));
  let top = anchor.bottom - size.height;
  let side: ChatReactionOverlayPlacement["side"] = "over";
  if (top < bounds.top + EDGE_GAP_PX) {
    top = anchor.bottom + BELOW_GAP_PX;
    side = "below";
  }
  if (top + size.height > bounds.bottom - EDGE_GAP_PX) {
    top = Math.max(bounds.top + EDGE_GAP_PX, bounds.bottom - EDGE_GAP_PX - size.height);
  }
  return { top, left, maxWidth, side };
}

// a transformed, filtered or contained ancestor becomes the containing block of a fixed element
// (storybook's docs blocks and many app shells do this); placement is in window coordinates, so
// subtract that block's origin.
function fixedOrigin(element: HTMLElement): { top: number; left: number } {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    const contained = /paint|layout|strict|content/.test(style.contain) || /size/.test(style.containerType);
    const changing = /transform|perspective|filter/.test(style.willChange);
    if (style.transform !== "none" || style.perspective !== "none" || style.filter !== "none"
      || (style.backdropFilter && style.backdropFilter !== "none") || contained || changing) {
      const rect = node.getBoundingClientRect();
      return { top: rect.top + node.clientTop, left: rect.left + node.clientLeft };
    }
  }
  return { top: 0, left: 0 };
}

export interface ChatReactionOverlayProps {
  messageId: string;
  // the message row; usually the element carrying data-message-id.
  anchor: HTMLElement;
  // keeps the overlay inside this element; defaults to the nearest chat scroll viewport, then the window.
  boundary?: HTMLElement;
  // the quick-react strip.
  quickOptions: readonly ChatReactionOption[];
  // the expanded grid; defaults to quickOptions.
  options?: readonly ChatReactionOption[];
  // keys the reader already added; picking one again calls onUnreact.
  selected?: readonly string[];
  // the expanded grid offers a text field for any key; defaults to true.
  allowCustom?: boolean;
  customMaxLength?: number;
  // replaces the expanded grid (options, allowCustom) with a host picker, for example EmojiFullPicker
  // from the emoji-picker subpath. onPick reacts (or unreacts a selected key) and closes.
  renderFullPicker?: (api: { onPick(key: string): void; onClose(): void }) => JSX.Element;
  translate: ChatReactionsTranslate;
  onReact(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  onClose(): void;
  // focus goes here after the overlay closes; defaults to whatever had focus when it opened.
  returnFocusTo?: HTMLElement;
  class?: string;
}

// keep in step with the overlay transition (--hx-motion-fast).
const EXIT_MS = 120;
const animated = () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// render one per thread, only while a message is active (see createMessageReaction).
export function ChatReactionOverlay(props: ChatReactionOverlayProps) {
  const [expanded, setExpanded] = createSignal(false);
  const [visible, setVisible] = createSignal(false);
  const [placement, setPlacement] = createSignal<ChatReactionOverlayPlacement | null>(null);
  const [origin, setOrigin] = createSignal({ top: 0, left: 0 });
  const previous = typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  // read once at setup: a host's keyed accessor may already be stale by cleanup time.
  const returnFocusTo = untrack(() => props.returnFocusTo) ?? previous;
  let overlay: HTMLDivElement | undefined;

  const bounds = (): ChatReactionOverlayRect => {
    const viewport = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
    const boundary = props.boundary ?? props.anchor.closest<HTMLElement>(".hx-chat-scroll__viewport");
    if (!boundary) return viewport;
    const rect = boundary.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return viewport;
    return {
      top: Math.max(viewport.top, rect.top),
      left: Math.max(viewport.left, rect.left),
      right: Math.min(viewport.right, rect.right),
      bottom: Math.min(viewport.bottom, rect.bottom),
    };
  };
  const reposition = () => {
    if (!overlay) return;
    const placement = placeReactionOverlay(
      props.anchor.getBoundingClientRect(),
      { width: overlay.offsetWidth, height: overlay.offsetHeight },
      bounds(),
    );
    const origin = fixedOrigin(overlay);
    setOrigin(origin);
    setPlacement({ ...placement, top: placement.top - origin.top, left: placement.left - origin.left });
  };
  // timers outlive the overlay when the host unmounts it mid-fade; cancel them on cleanup.
  let frame: number | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  const show = () => {
    frame = requestAnimationFrame(() => setVisible(true));
  };
  // fade out first, then run the change; without motion it runs at once.
  let leaving = false;
  const fadeOut = (then: () => void) => {
    if (leaving) return;
    leaving = true;
    setVisible(false);
    const done = () => {
      exitTimer = undefined;
      leaving = false;
      then();
    };
    if (animated()) exitTimer = setTimeout(done, EXIT_MS);
    else done();
  };
  const close = () => fadeOut(() => props.onClose());
  const expand = () => fadeOut(() => {
    setExpanded(true);
    reposition();
    show();
  });

  const pick = (key: string) => {
    if (typeof navigator !== "undefined") navigator.vibrate?.(10);
    if (props.selected?.includes(key) && props.onUnreact) props.onUnreact(props.messageId, key);
    else props.onReact(props.messageId, key);
    props.onClose();
  };

  onMount(() => {
    reposition();
    show();
    const onScroll = (event: Event) => {
      // scrolling the thread drops the overlay; scrolling inside it (or inside a picker's shadow root) does not.
      if (overlay && event.composedPath().includes(overlay)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", reposition);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    if (overlay) observer?.observe(overlay);
    onCleanup(() => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", reposition);
      observer?.disconnect();
    });
  });

  onCleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (exitTimer !== undefined) clearTimeout(exitTimer);
    if (returnFocusTo?.isConnected) returnFocusTo.focus({ preventScroll: true });
  });

  return (
    <>
      <div
        class="hx-chat-reaction-overlay__backdrop"
        style={{ top: `${-origin().top}px`, left: `${-origin().left}px` }}
        onClick={close}
      />
      <div
        ref={element => (overlay = element)}
        class={joinClasses("hx-chat-reaction-overlay", props.class)}
        data-side={placement()?.side}
        data-expanded={expanded() ? "true" : undefined}
        data-visible={visible() ? "true" : undefined}
        style={{
          top: `${placement()?.top ?? 0}px`,
          left: `${placement()?.left ?? 0}px`,
          "max-inline-size": placement() ? `${placement()!.maxWidth}px` : undefined,
        }}
      >
        <Show
          when={expanded()}
          fallback={
            <ChatReactionPicker
              variant="bar"
              options={props.quickOptions}
              selected={props.selected}
              translate={props.translate}
              autofocus
              onPick={pick}
              onMore={expand}
              onClose={close}
            />
          }
        >
          <Show
            when={props.renderFullPicker}
            fallback={
              <ChatReactionPicker
                variant="grid"
                options={props.options ?? props.quickOptions}
                selected={props.selected}
                translate={props.translate}
                allowCustom={props.allowCustom ?? true}
                customMaxLength={props.customMaxLength}
                autofocus
                onPick={pick}
                onClose={close}
              />
            }
          >
            {render => (
              <div
                ref={element => onMount(() => element.focus({ preventScroll: true }))}
                class="hx-chat-reaction-overlay__full"
                tabIndex={-1}
                aria-label={props.translate("pick-reaction")}
                role="group"
              >
                {untrack(() => render()({ onPick: pick, onClose: close }))}
              </div>
            )}
          </Show>
        </Show>
      </div>
    </>
  );
}

export interface ChatReactionTriggerProps {
  messageId: string;
  translate: ChatReactionsTranslate;
  // anchor is the nearest element with data-message-id, else the button's parent.
  onOpen(messageId: string, anchor: HTMLElement, trigger: HTMLElement): void;
  // set while this message's overlay is open.
  expanded?: boolean;
  class?: string;
}

// the desktop affordance: shows on row hover or focus; touch readers long-press the row instead.
export function ChatReactionTrigger(props: ChatReactionTriggerProps) {
  return (
    <button
      type="button"
      class={joinClasses("hx-chat-reaction-trigger", props.class)}
      aria-label={props.translate("add-reaction")}
      title={props.translate("add-reaction")}
      aria-haspopup="true"
      aria-expanded={props.expanded ? "true" : "false"}
      onClick={event => {
        const button = event.currentTarget;
        const anchor = button.closest<HTMLElement>("[data-message-id]") ?? button.parentElement ?? button;
        props.onOpen(props.messageId, anchor, button);
      }}
    >
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M15.5 8.2A6.5 6.5 0 1 1 9.8 2.55" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        <circle cx="6.3" cy="7.5" r="1" fill="currentColor" />
        <circle cx="10.7" cy="7.5" r="1" fill="currentColor" />
        <path d="M5.8 11.2C6.8 12.6 10.2 12.6 11.2 11.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
        <path d="M14 1.5v4M12 3.5h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      </svg>
    </button>
  );
}
