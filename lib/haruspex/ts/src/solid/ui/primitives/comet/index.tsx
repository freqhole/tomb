import { createEffect, createSignal, onCleanup, type JSX } from "solid-js";

export interface CometProps {
  /** false stops the ring: the head finishes its turn to the resting corner while the tail fades, then the ring glows once. */
  active?: boolean;
  /** the ring color; magenta (`--hx-comet`) until the host knows better. */
  color?: string;
  /** comets sharing a name hand their spin on, so a loading placeholder swapped for the real thing settles instead of snapping. */
  name?: string;
  class?: string;
  children: JSX.Element;
}

const spinning = new Set<string>();
// the head rests at the bottom-right corner, where the presence dot sits when still.
const REST = 0.375;

/**
 * a comet tail turning around a round child, drawn without waiting on any data. a positioned descendant marked
 * `data-comet-head` (the avatar's presence dot) rides the ring as the comet's head. decorative: the host names the busy state.
 * every comet keeps time with the page, so a remounted one carries on mid-turn. the head rides at half the comet's width.
 */
export function Comet(props: CometProps) {
  let root!: HTMLSpanElement;
  const [turning, setTurning] = createSignal(props.active !== false || (!!props.name && spinning.has(props.name)));
  const [settled, setSettled] = createSignal(false);
  const active = () => props.active !== false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    clearTimeout(timer);
    if (active()) {
      setTurning(true);
      if (props.name) spinning.add(props.name);
    } else if (turning()) {
      const animation = root.getAnimations?.({ subtree: true }).find(entry => (entry as CSSAnimation).animationName === "hx-comet");
      const duration = Number(animation?.effect?.getTiming().duration) || 0;
      const at = duration ? (Number(animation?.currentTime) % duration) / duration : REST;
      // never settle in less than a third of a turn, so the tail always has time to fade out.
      const wait = (REST - at + 1) % 1;
      timer = setTimeout(() => {
        setTurning(false);
        setSettled(true);
        if (props.name) spinning.delete(props.name);
      }, (wait < 1 / 3 ? wait + 1 : wait) * duration);
    }
  });
  createEffect(() => {
    if (!turning()) return;
    root.style.setProperty("--hx-comet-r", `${root.offsetWidth / 2}px`);
    for (const animation of root.getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0;
  });
  onCleanup(() => {
    clearTimeout(timer);
    if (props.name && !active()) spinning.delete(props.name);
  });
  return <span ref={element => { root = element; }} data-hxp="comet" data-active={turning() ? "" : undefined} data-settling={turning() && !active() ? "" : undefined}
    data-settled={settled() && !turning() ? "" : undefined}
    class={props.class} style={props.color ? { "--hx-comet-color": props.color } : undefined}>{props.children}</span>;
}
