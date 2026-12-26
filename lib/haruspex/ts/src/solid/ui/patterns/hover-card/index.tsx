import { HoverCard as KHoverCard } from "@kobalte/core/hover-card";
import { createSignal, createUniqueId, type JSX } from "solid-js";
import { Button } from "../../primitives/index.js";
import { FloatingTheme } from "../floating-theme.jsx";

export interface HoverCardProps {
  trigger: JSX.Element;
  label: string;
  triggerHasLabel?: boolean;
  children: JSX.Element;
}

export function HoverCard(props: HoverCardProps) {
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [trigger, setTrigger] = createSignal<HTMLButtonElement>();
  let content: HTMLElement | undefined;
  let restoringFocus = false;
  let tapOpen = false;
  const change = (next: boolean) => {
    const restore = !next && content?.contains(document.activeElement);
    if (!next) tapOpen = false;
    setOpen(next);
    if (restore) {
      restoringFocus = true;
      trigger()?.focus({ preventScroll: true });
      restoringFocus = false;
    }
  };
  return <KHoverCard open={open()} onOpenChange={change} placement="bottom-start" openDelay={250}>
    <KHoverCard.Trigger as={Button} role="button" variant="ghost" ref={setTrigger} data-hx-pattern="hover-trigger"
      aria-label={props.triggerHasLabel ? undefined : props.label} aria-expanded={open()} aria-controls={open() ? id : undefined}
      onFocus={event => {
        if (restoringFocus || !event.currentTarget.matches(":focus-visible")) event.preventDefault();
      }}
      onClick={event => {
        if (event.detail > 0 && tapOpen) change(false);
        else {
          tapOpen = event.detail > 0;
          change(true);
          if (!event.detail) queueMicrotask(() => content?.focus({ preventScroll: true }));
        }
      }}>{props.trigger}</KHoverCard.Trigger>
    <KHoverCard.Portal>
      <FloatingTheme trigger={trigger()}>
        <KHoverCard.Content as="section" ref={element => { content = element; }} data-hx-pattern="hover-card"
          id={id} tabIndex={-1} aria-label={props.label} on:focusout={event => {
            if (!content?.contains(event.relatedTarget as Node | null)) change(false);
          }}>{props.children}</KHoverCard.Content>
      </FloatingTheme>
    </KHoverCard.Portal>
  </KHoverCard>;
}
