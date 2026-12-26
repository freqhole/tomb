import { createSignal, For, Show } from "solid-js";
import { joinClasses } from "../../join-classes.js";
import { holdHandlers } from "../../patterns/pill-bar/long-press.js";
import type { ChatReaction, ChatReactionOption } from "../types.js";
import { ChatReactionPicker } from "./reaction-picker.jsx";
import { useT } from "../../i18n/context.jsx";

export interface ChatReactionRowProps {
  messageId: string;
  reactions?: readonly ChatReaction[];
  // picker choices; without options (or onOpenPicker or allowCustom) or onReact there is no add button.
  options?: readonly ChatReactionOption[];
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
  // the inline picker offers a text field for any key.
  allowCustom?: boolean;
  // when set, the add button hands off to a shared overlay instead of the inline picker.
  // anchor is the nearest element with data-message-id, else the row.
  onOpenPicker?(messageId: string, anchor: HTMLElement, trigger: HTMLElement): void;
  class?: string;
}

export function ChatReactionRow(props: ChatReactionRowProps) {
  const t = useT();
  const [picking, setPicking] = createSignal(false);
  // the chip held (or right clicked) to list who reacted; touch has no hover title.
  const [who, setWho] = createSignal<string>();
  const whoReacted = () => reactions().find(reaction => reaction.key === who());
  let addButton: HTMLButtonElement | undefined;
  let group: HTMLDivElement | undefined;
  const reactions = () => props.reactions?.filter(reaction => reaction.count > 0) ?? [];
  const mineKeys = () => reactions().filter(reaction => reaction.mine).map(reaction => reaction.key);
  const canAdd = () => !!props.onReact && (!!props.onOpenPicker || !!props.allowCustom || (props.options?.length ?? 0) > 0);
  const toggle = (key: string, mine: boolean) => {
    if (mine) props.onUnreact?.(props.messageId, key);
    else props.onReact?.(props.messageId, key);
  };
  const closePicker = () => {
    setPicking(false);
    addButton?.focus();
  };

  return (
    <Show when={reactions().length > 0 || canAdd()}>
      <div
        ref={element => (group = element)}
        class={joinClasses("hx-chat-reactions", props.class)}
        role="group"
        aria-label={t("chat-reactions")}
      >
        <For each={reactions()}>
          {reaction => {
            const hold = holdHandlers(
              () => setWho(current => (current === reaction.key || !reaction.senders?.length ? undefined : reaction.key)),
              () => {
                setWho(undefined);
                toggle(reaction.key, reaction.mine);
              },
            );
            return (
              <button
                type="button"
                class="hx-chat-reactions__chip"
                aria-pressed={reaction.mine ? "true" : "false"}
                aria-label={t("chat-reaction-count", { reaction: reaction.key, count: reaction.count })}
                title={reaction.senders?.length
                  ? t("chat-reacted-by", { reaction: reaction.key, names: reaction.senders.join(", ") })
                  : undefined}
                aria-disabled={(reaction.mine ? !props.onUnreact : !props.onReact) || undefined}
                data-own-menu
                {...hold}
                onClick={() => {
                  if (reaction.mine ? props.onUnreact : props.onReact) hold.onClick();
                }}
                onContextMenu={event => {
                  event.stopPropagation();
                  hold.onContextMenu(event);
                }}
              >
                <span>{reaction.key}</span>
                <span class="hx-chat-reactions__count">{reaction.count}</span>
              </button>
            );
          }}
        </For>
        <Show when={canAdd()}>
          <button
            ref={element => (addButton = element)}
            type="button"
            class="hx-chat-reactions__add"
            aria-label={t("chat-add-reaction")}
            title={t("chat-add-reaction")}
            aria-expanded={picking() ? "true" : "false"}
            onClick={event => {
              const open = props.onOpenPicker;
              if (!open) {
                setPicking(value => !value);
                return;
              }
              const button = event.currentTarget;
              open(props.messageId, button.closest<HTMLElement>("[data-message-id]") ?? group ?? button, button);
            }}
          >
            +
          </button>
          <Show when={picking()}>
            <ChatReactionPicker
              class="hx-chat-reactions__picker"
              options={props.options ?? []}
              selected={mineKeys()}
              allowCustom={props.allowCustom}
              autofocus
              onPick={key => {
                toggle(key, mineKeys().includes(key));
                closePicker();
              }}
              onClose={closePicker}
            />
          </Show>
        </Show>
        <Show when={whoReacted()?.senders?.length ? whoReacted() : undefined}>
          {reaction => (
            <p class="hx-chat-reactions__who" role="status">
              {t("chat-reacted-by", { reaction: reaction().key, names: reaction().senders!.join(", ") })}
            </p>
          )}
        </Show>
      </div>
    </Show>
  );
}
