import { createMemo, createSignal, createUniqueId, onCleanup, Show, type JSX } from "solid-js";
import { Button, Icon, Text, type ButtonProps } from "../../primitives/index.js";
import { ContextMenu, type MenuAction } from "../menu/index.jsx";
import { useT } from "../../i18n/context.jsx";
import { touchSwipe } from "./swipe.js";

export interface RowActions {
  primary: () => void;
  swipe?: MenuAction;
  menu?: readonly MenuAction[];
}

export interface RowProps {
  leading?: JSX.Element;
  title: JSX.Element;
  label?: string;
  triggerTitle?: string;
  subtitle?: JSX.Element;
  // an optional third line under the subtitle, e.g. tag and app chips.
  detail?: JSX.Element;
  meta?: JSX.Element;
  trailing?: JSX.Element;
  describeTrailing?: boolean;
  actions: RowActions;
  selected?: boolean;
  /** tints the row; screen readers hear "unread" as its description. */
  unread?: boolean;
  disabled?: boolean;
  tabIndex?: number;
  class?: string;
}

export function Row(props: RowProps) {
  const t = useT();
  const id = createUniqueId();
  const [revealed, setRevealed] = createSignal(false);
  let touch: PointerEvent | undefined;
  let primaryButton: HTMLButtonElement | undefined;
  let suppressClick = false;
  const menu = createMemo(() => {
    const { menu = [], swipe } = props.actions;
    return swipe && !menu.some(item => item.id === swipe.id) ? [...menu, swipe] : menu;
  });
  const swipe = () => props.actions.swipe?.disabled ? undefined : props.actions.swipe;
  const personTrigger = (event: Event) => event.target instanceof Element &&
    event.target.closest('[data-hx-pattern="hover-trigger"]');
  // the profile button sits above the row trigger, but it is still in the row's menu hit area.
  const forwardPointer = (event: PointerEvent) => {
    if (!props.actions.menu?.length || !personTrigger(event)) return;
    if (event.type === "pointerdown") suppressClick = false;
    if (event.pointerType !== "mouse") {
      primaryButton?.dispatchEvent(new PointerEvent(event.type, event));
    }
  };
  const trigger: ButtonProps & { "data-row-trigger": string } = {
    "data-row-trigger": "",
    get "aria-label"() { return props.label; },
    get "aria-labelledby"() { return props.label ? undefined : id; },
    get title() { return props.triggerTitle; },
    get "aria-describedby"() {
      return [props.unread && `${id}-unread`, props.subtitle && `${id}-subtitle`, props.describeTrailing && `${id}-trailing`]
        .filter(Boolean).join(" ") || undefined;
    },
    get "aria-current"() { return props.selected || undefined; },
    get disabled() { return props.disabled; },
    get tabIndex() { return props.tabIndex; },
    ref: element => { primaryButton = element; },
    onPointerDown(event) {
      suppressClick = false;
      if (event.pointerType !== "touch" || !event.isPrimary || !swipe()) return;
      touch = event;
    },
    onPointerCancel(event) {
      if (touch?.pointerId === event.pointerId) touch = undefined;
    },
    onPointerUp(event) {
      if (touch?.pointerId !== event.pointerId) return;
      const start = touch;
      touch = undefined;
      if (suppressClick) return;
      const direction = touchSwipe(start, event, event.currentTarget.matches(":dir(rtl)"));
      if (!direction) return;
      suppressClick = true;
      setRevealed(direction === "reveal");
    },
    onKeyDown(event) {
      if (event.key === "Escape" && revealed()) {
        event.preventDefault();
        setRevealed(false);
      }
    },
    onClick(event) {
      if (suppressClick && event.detail > 0) {
        suppressClick = false;
        return;
      }
      setRevealed(false);
      props.actions.primary();
    },
  };
  return <div data-hx-pattern="row" class={props.class} data-swipeable={swipe() ? "" : undefined} data-unread={props.unread ? "" : undefined}>
    <div data-row-main on:pointerdown={forwardPointer} on:pointermove={forwardPointer}
      on:pointerup={forwardPointer} on:pointercancel={forwardPointer}
      on:contextmenu={event => {
        if (props.actions.menu?.length && personTrigger(event) &&
          primaryButton?.dispatchEvent(new MouseEvent(event.type, event)) === false) event.preventDefault();
      }}
      ref={element => {
        const afterLongPress = (event: MouseEvent) => {
          if (event.detail > 0 && suppressClick && personTrigger(event)) {
            suppressClick = false;
            event.stopPropagation();
          }
        };
        element.addEventListener("click", afterLongPress, true);
        onCleanup(() => element.removeEventListener("click", afterLongPress, true));
      }}>
      <Show when={menu().length > 0} fallback={<Button variant="ghost" {...trigger} />}>
        <ContextMenu items={menu()} trigger={trigger} onOpenChange={open => {
          if (open) {
            suppressClick = true;
            setRevealed(false);
          }
        }} />
      </Show>
      <Show when={props.leading}><div data-row-side>{props.leading}</div></Show>
      <div data-row-text>
        <Show when={props.unread}><span id={`${id}-unread`} hidden>{t("inbox-share-unread")}</span></Show>
        <div id={id} data-row-title>{props.title}</div>
        <Show when={props.subtitle}><Text as="div" id={`${id}-subtitle`} size="caption" tone="muted">{props.subtitle}</Text></Show>
        <Show when={props.detail}><div data-row-detail>{props.detail}</div></Show>
      </div>
      <Show when={props.meta}><Text as="div" data-row-side size="caption" tone="muted">{props.meta}</Text></Show>
      <Show when={props.trailing}><div data-row-side id={props.describeTrailing ? `${id}-trailing` : undefined}>{props.trailing}</div></Show>
    </div>
    <Show when={revealed() && !props.disabled && swipe()}>{action => <Button data-row-swipe
      variant={action().danger ? "danger" : "secondary"} onClick={() => {
        const select = action().onSelect;
        setRevealed(false);
        primaryButton?.focus({ preventScroll: true });
        select();
      }}>
      <Show when={action().icon}>{icon => <Icon name={icon()} />}</Show>
      {action().label}
    </Button>}</Show>
  </div>;
}
