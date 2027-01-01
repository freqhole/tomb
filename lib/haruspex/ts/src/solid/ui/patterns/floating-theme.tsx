import { createEffect, createSignal, onCleanup, type JSX } from "solid-js";

// Kobalte portals escape a scrolling surface and its local theme scope.
export function FloatingTheme(props: { trigger?: HTMLElement; children: JSX.Element }) {
  const [theme, setTheme] = createSignal<string>();
  createEffect(() => {
    const scope = props.trigger?.closest("[data-theme]");
    if (!scope) return;
    const sync = () => setTheme(scope.getAttribute("data-theme") ?? undefined);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(scope, { attributeFilter: ["data-theme"] });
    onCleanup(() => observer.disconnect());
  });
  return <div data-hx-floating-layer data-theme={theme()}>{props.children}</div>;
}
