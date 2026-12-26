import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useT } from "../../i18n/context.jsx";

export interface LoadingProps {
  variant?: "inline" | "skeleton";
  rows?: number;
  class?: string;
}

/*
 * loading rules:
 * show nothing for the first 150 ms
 * never block the whole panel on network
 * skeleton rows for lists
 * keep layout stable with no jumps
 */
export function Loading(props: LoadingProps) {
  const t = useT();
  const [visible, setVisible] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onMount(() => {
    timer = setTimeout(() => setVisible(true), 150);
  });
  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  const rows = () => Math.max(1, props.rows ?? 3);
  return (
    <Show when={visible()}>
      <Show when={props.variant === "skeleton"} fallback={
        <span data-hxp="loading" data-variant="inline" class={props.class} role="status" aria-label={t("ui-loading")}>
          <span aria-hidden="true" />
        </span>
      }>
        <div data-hxp="loading" data-variant="skeleton" class={props.class} role="status" aria-label={t("ui-loading")} aria-busy="true">
          <For each={Array.from({ length: rows() })}>{() => <span aria-hidden="true" />}</For>
        </div>
      </Show>
    </Show>
  );
}
