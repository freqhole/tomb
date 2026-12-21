import { createEffect, For, onCleanup, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type FriendContextMenuAction = "dm" | "alias" | "block" | "remove";
export type FriendContextMenuKey = "menu" | "dm" | "alias" | "block" | "unblock" | "remove";

export const FRIEND_CONTEXT_MENU_ACTIONS: readonly FriendContextMenuAction[] = ["dm", "alias", "block", "remove"];

export interface FriendContextMenuProps {
  open: boolean;
  friendId: string;
  translate: (key: FriendContextMenuKey) => string;
  // which actions to list, in order; defaults to all of them.
  actions?: readonly FriendContextMenuAction[];
  blocked?: boolean;
  onDm?(friendId: string): void;
  onAlias?(friendId: string): void;
  onBlock?(friendId: string, blocked: boolean): void;
  onRemove?(friendId: string): void;
  onClose?(): void;
  class?: string;
}

export function FriendContextMenu(props: FriendContextMenuProps) {
  let menu: HTMLDivElement | undefined;
  const items = () => Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  const focusAt = (index: number) => {
    const all = items();
    if (all.length > 0) all[(index + all.length) % all.length].focus();
  };
  const label = (action: FriendContextMenuAction): FriendContextMenuKey =>
    action === "block" && props.blocked ? "unblock" : action;
  const handlerFor = (action: FriendContextMenuAction): (() => void) | undefined => {
    const id = props.friendId;
    switch (action) {
      case "dm": return props.onDm && (() => props.onDm?.(id));
      case "alias": return props.onAlias && (() => props.onAlias?.(id));
      case "block": return props.onBlock && (() => props.onBlock?.(id, !props.blocked));
      case "remove": return props.onRemove && (() => props.onRemove?.(id));
    }
  };

  createEffect(() => {
    if (!props.open) return;
    queueMicrotask(() => focusAt(0));
    const outside = (event: PointerEvent) => {
      if (menu && !menu.contains(event.target as Node)) props.onClose?.();
    };
    document.addEventListener("pointerdown", outside);
    onCleanup(() => document.removeEventListener("pointerdown", outside));
  });

  return (
    <Show when={props.open}>
      <div
        ref={element => (menu = element)}
        role="menu"
        aria-label={props.translate("menu")}
        class={joinClasses("hx-friend-menu", props.class)}
        onKeyDown={event => {
          const index = items().indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === "Escape" || event.key === "Tab") {
            if (event.key === "Escape") event.preventDefault();
            props.onClose?.();
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            focusAt(index + 1);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            focusAt(index - 1);
          } else if (event.key === "Home") {
            event.preventDefault();
            focusAt(0);
          } else if (event.key === "End") {
            event.preventDefault();
            focusAt(-1);
          }
        }}
      >
        <For each={props.actions ?? FRIEND_CONTEXT_MENU_ACTIONS}>
          {action => (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              class="hx-friend-menu__item"
              data-action={action}
              disabled={!handlerFor(action)}
              onClick={() => {
                handlerFor(action)?.();
                props.onClose?.();
              }}
            >
              {props.translate(label(action))}
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}
