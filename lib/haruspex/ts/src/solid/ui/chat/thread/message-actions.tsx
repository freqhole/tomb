import { createSignal, createUniqueId, onMount, Show } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { Menu, type MenuAction } from "../../patterns/menu/index.jsx";
import { holdHandlers } from "../../patterns/pill-bar/long-press.js";
import { Button, IconButton } from "../../primitives/index.js";
import { CHAT_EDIT_LIMIT, type ChatDeleteScope, type ChatMessage, type ChatMessageActions } from "../types.js";

type Translate = ReturnType<typeof useT>;
type Point = { x: number; y: number };

// the one list behind the hover bar's "more" button, a right click, a long press and the context menu key.
export function chatMessageMenuItems(
  message: ChatMessage,
  actions: ChatMessageActions | undefined,
  t: Translate,
  hooks: { react?(): void; requestDelete(): void },
): MenuAction[] {
  if (message.deleted) return [];
  const own = message.direction === "own";
  const items: MenuAction[] = [];
  if (hooks.react) items.push({ id: "react", label: t("chat-add-reaction"), icon: "smile", onSelect: hooks.react });
  if (actions?.onReply) items.push({ id: "reply", label: t("chat-reply"), icon: "reply", onSelect: () => actions.onReply?.(message) });
  if (actions?.onCopy && message.text) items.push({ id: "copy", label: t("chat-copy"), icon: "copy", onSelect: () => actions.onCopy?.(message) });
  if (own && actions?.onEdit && (message.edited?.count ?? 0) < CHAT_EDIT_LIMIT) {
    items.push({ id: "edit", label: t("chat-edit"), icon: "edit", onSelect: () => actions.onEdit?.(message) });
  }
  if (actions?.onDelete) items.push({ id: "delete", label: t("chat-delete"), icon: "trash", danger: true, onSelect: hooks.requestDelete });
  return items;
}

export interface ChatMessageMenuState {
  open: () => boolean;
  anchor: () => Point | undefined;
  setOpen(open: boolean, at?: Point): void;
}

export function createChatMessageMenu(): ChatMessageMenuState {
  const [open, setOpenSignal] = createSignal(false);
  const [anchor, setAnchor] = createSignal<Point>();
  return {
    open,
    anchor,
    setOpen(value, at) {
      setAnchor(value ? at : undefined);
      setOpenSignal(value);
    },
  };
}

const PASS_THROUGH = "a[href], input, textarea, select, [contenteditable]";

// a right click, a touch long press and the context menu key open the row menu at the press point. links,
// fields and selected text keep the browser menu.
export function chatMessageGestures(menu: ChatMessageMenuState, enabled: () => boolean) {
  let point: Point | undefined;
  let held = false;
  const hold = holdHandlers(() => {
    held = true;
    menu.setOpen(true, point);
  }, () => {});
  return {
    // the click that ends a hold is swallowed, so holding a reaction chip or a quote only opens the menu.
    onClickCapture(event: MouseEvent) {
      if (!held) return;
      held = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onPointerDown(event: PointerEvent) {
      held = false;
      if (!enabled() || event.pointerType === "mouse") return;
      if (event.target instanceof Element && event.target.closest(PASS_THROUGH)) return;
      point = { x: event.clientX, y: event.clientY };
      hold.onPointerDown(event);
    },
    onPointerMove: hold.onPointerMove,
    onPointerUp: hold.onPointerUp,
    onPointerCancel: hold.onPointerCancel,
    onPointerLeave: hold.onPointerLeave,
    onContextMenu(event: MouseEvent) {
      if (!enabled() || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest(PASS_THROUGH)) return;
      if (!getSelection()?.isCollapsed) return;
      // the context menu key reports no position; the menu then opens under the "more" button.
      event.preventDefault();
      // a touch hold fires the timer and then this event; the menu is already open by then.
      if (!menu.open()) menu.setOpen(true, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
    },
    onKeyDown(event: KeyboardEvent) {
      if (!enabled() || event.defaultPrevented) return;
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      if (event.target instanceof Element && event.target.closest(PASS_THROUGH)) return;
      event.preventDefault();
      menu.setOpen(true);
    },
  };
}

export interface ChatMessageActionBarProps {
  message: ChatMessage;
  items: readonly MenuAction[];
  menu: ChatMessageMenuState;
  onReact?(trigger: HTMLElement): void;
  onReply?(): void;
}

// the desktop bar on the row's top edge: react, reply and more. touch readers long-press the row instead.
export function ChatMessageActionBar(props: ChatMessageActionBarProps) {
  const t = useT();
  return (
    <div class="hx-chat-messages__actions" role="toolbar" aria-label={t("chat-message-actions")}
      data-open={props.menu.open() ? "true" : undefined} onPointerDown={event => {
        if (event.pointerType !== "mouse" || event.button !== 0) return;
        const button = event.target instanceof Element ? event.target.closest("button") : null;
        if (!button) return;
        // WebKit otherwise focuses the message row after the menu opens, dismissing it.
        event.preventDefault();
        button.focus({ preventScroll: true });
      }}>
      <Show when={props.onReact}>
        {react => <IconButton icon="smile" label={t("chat-add-reaction")} title={t("chat-add-reaction")}
          onClick={event => react()(event.currentTarget)} />}
      </Show>
      <Show when={props.onReply}>
        {reply => <IconButton icon="reply" label={t("chat-reply")} title={t("chat-reply")} onClick={() => reply()()} />}
      </Show>
      <Show when={props.items.length > 0}>
        <Menu label={t("chat-more-actions")} icon="more" items={props.items}
          open={props.menu.open()} anchor={props.menu.anchor()} onOpenChange={open => props.menu.setOpen(open)} />
      </Show>
    </div>
  );
}

export interface ChatDeleteConfirmProps {
  own: boolean;
  onDelete(scope: ChatDeleteScope): void;
  onCancel(): void;
}

// one line of copy and the choices; "for everyone" only on own messages, "for me" stays on this device.
export function ChatDeleteConfirm(props: ChatDeleteConfirmProps) {
  const t = useT();
  const note = createUniqueId();
  let cancel: HTMLButtonElement | undefined;
  onMount(() => cancel?.focus({ preventScroll: true }));
  return (
    <div class="hx-chat-messages__confirm" role="group" aria-label={t("chat-delete-question")} aria-describedby={note}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        props.onCancel();
      }}>
      <p id={note}>{t(props.own ? "chat-delete-everyone-note" : "chat-delete-me-note")}</p>
      <div class="hx-actions">
        <Button ref={element => (cancel = element)} onClick={props.onCancel}>{t("chat-cancel")}</Button>
        <Show when={props.own}>
          <Button variant="danger" onClick={() => props.onDelete("everyone")}>{t("chat-delete-everyone")}</Button>
        </Show>
        <Button variant={props.own ? "secondary" : "danger"} onClick={() => props.onDelete("me")}>{t("chat-delete-me")}</Button>
      </div>
    </div>
  );
}
