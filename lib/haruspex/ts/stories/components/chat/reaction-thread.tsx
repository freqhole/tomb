import {
  ChatReactionOverlay,
  ChatReactionRow,
  ChatThread,
  createMessageReaction,
  type ChatMessage,
  type ChatThreadProps,
} from "@freqhole/haruspex/solid/ui";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { createMemo, Show, splitProps, untrack } from "solid-js";
import { people } from "../../_data/cast";
import { quickReactionOptions } from "./fixtures";

// gutter avatar from the cast, so nancy's own rows show her initial instead of the one from "you".
export const castAvatar = (message: ChatMessage) => {
  const person = Object.values(people).find(candidate => candidate.id === message.authorId);
  return person && <span class={`hx-avatar hx-avatar--${person.tone}`} aria-hidden="true">
    {person.picture
      ? <img src={person.picture} alt="" style={{ width: "100%", height: "100%", "object-fit": "cover", "border-radius": "var(--hx-radius-full)" }} />
      : person.initials}
  </span>;
};

// story composition: a thread whose rows carry reaction chips and an add chip, sharing one overlay
// (also opened by a long press on a message) with the emoji-picker subpath as the full picker.
export function ReactionThread(props: ChatThreadProps) {
  const [own, threadProps] = splitProps(props, ["onReact", "onUnreact"]);
  const reactions = createMessageReaction();
  const messages = createMemo(() => props.groups.flatMap(day => day.messages));
  const selected = (messageId: string) =>
    messages().find(message => message.id === messageId)?.reactions?.filter(reaction => reaction.mine).map(reaction => reaction.key);

  const extras = (message: ChatMessage) => (<>
    {untrack(() => threadProps.renderExtras?.(message))}
    <ChatReactionRow
      messageId={message.id}
      reactions={message.reactions}
      onReact={own.onReact}
      onUnreact={own.onUnreact}
      onOpenPicker={reactions.open}
    />
  </>);

  return (
    <div {...reactions.handlers()}>
      <ChatThread avatar={castAvatar} {...threadProps} renderExtras={extras} />
      <Show when={reactions.active()}>
        {active => (
          <ChatReactionOverlay
            messageId={active().messageId}
            anchor={active().anchor}
            boundary={active().anchor.closest<HTMLElement>(".hx-thread-list__viewport") ?? undefined}
            returnFocusTo={active().trigger}
            quickOptions={quickReactionOptions}
            renderFullPicker={EmojiFullPicker}
            selected={selected(active().messageId)}
            onReact={(messageId, key) => own.onReact?.(messageId, key)}
            onUnreact={own.onUnreact}
            onClose={reactions.close}
          />
        )}
      </Show>
    </div>
  );
}
