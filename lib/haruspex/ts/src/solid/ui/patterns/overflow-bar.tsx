import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";

export function OverflowBar(props: { children: JSX.Element; hidden?: boolean; end?: JSX.Element }) {
  let viewport!: HTMLDivElement;
  const [atStart, setAtStart] = createSignal(true);
  const [atEnd, setAtEnd] = createSignal(true);
  const sync = () => {
    const offset = Math.abs(viewport.scrollLeft);
    setAtStart(offset < 1);
    setAtEnd(viewport.scrollWidth - viewport.clientWidth - offset < 1);
  };
  onMount(() => {
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    onCleanup(() => observer.disconnect());
  });
  return <div hidden={props.hidden} data-hx-pattern="overflow-bar" data-fade-start={!atStart() ? "" : undefined} data-fade-end={!atEnd() ? "" : undefined}>
    <div ref={element => { viewport = element; }} data-scroll-viewport onScroll={sync}
      on:focusin={event => {
        if (event.target instanceof HTMLElement)
          event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }}>{props.children}</div>
    <Show when={props.end}><div data-overflow-end>{props.end}</div></Show>
  </div>;
}
