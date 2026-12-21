import { createEffect, createSignal, on, onMount, Show, type JSX } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { useT } from "../../i18n/context.jsx";

export const DEFAULT_CHAT_BOTTOM_THRESHOLD_PX = 48;

export interface ChatScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

// the reader counts as "at the latest message" when the gap below the viewport is within the threshold.
export function isNearBottom(metrics: ChatScrollMetrics, threshold = DEFAULT_CHAT_BOTTOM_THRESHOLD_PX): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;
}

export interface ChatScrollAreaProps {
  // grows when messages arrive; any change is treated as new content.
  itemCount: number;
  threshold?: number;
  onJumpToLatest?(): void;
  children: JSX.Element;
  class?: string;
}

export function ChatScrollArea(props: ChatScrollAreaProps) {
  const t = useT();
  let viewport: HTMLDivElement | undefined;
  const [atBottom, setAtBottom] = createSignal(true);
  const [hasNew, setHasNew] = createSignal(false);
  const scrollToBottom = () => {
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  };

  onMount(scrollToBottom);

  createEffect(on(() => props.itemCount, (count, previous) => {
    if (previous === undefined || count <= previous) return;
    if (atBottom()) scrollToBottom();
    else setHasNew(true);
  }));

  return (
    <div class={joinClasses("hx-chat-scroll", props.class)}>
      <div
        ref={element => (viewport = element)}
        class="hx-chat-scroll__viewport"
        role="region"
        aria-label={t("chat-history")}
        tabIndex={0}
        onScroll={event => {
          const bottom = isNearBottom(event.currentTarget, props.threshold);
          setAtBottom(bottom);
          if (bottom) setHasNew(false);
        }}
      >
        {props.children}
      </div>
      <Show when={hasNew()}>
        <button
          type="button"
          class="hx-chat-scroll__jump"
          onClick={() => {
            scrollToBottom();
            setAtBottom(true);
            setHasNew(false);
            props.onJumpToLatest?.();
          }}
        >
          {t("chat-new-messages")}
        </button>
      </Show>
    </div>
  );
}
