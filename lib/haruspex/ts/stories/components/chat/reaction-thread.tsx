import {
  ChatReactionOverlay,
  ChatReactionRow,
  ChatReactionTrigger,
  ChatThread,
  createMessageReaction,
  type ChatMessage,
  type ChatThreadProps,
} from "@freqhole/haruspex/solid/ui";
import { createMemo, Show, splitProps } from "solid-js";
import { people } from "../../_data/cast";
import { moreReactionOptions, quickReactionOptions, translateReactions } from "./fixtures";

// gutter avatar from the cast, so nancy's own rows show her initial instead of the one from "you".
export const castAvatar = (message: ChatMessage) => {
  const person = Object.values(people).find(candidate => candidate.id === message.authorId);
  return person && <span class={`hx-avatar hx-avatar--${person.tone}`} aria-hidden="true">{person.initials}</span>;
};

// story composition: a thread whose rows carry reaction chips and a hover trigger, sharing one overlay.
export function ReactionThread(props: ChatThreadProps) {
  const [own, threadProps] = splitProps(props, ["onReact", "onUnreact"]);
  const reactions = createMessageReaction();
  const messages = createMemo(() => props.groups.flatMap(day => day.messages));
  const selected = (messageId: string) =>
    messages().find(message => message.id === messageId)?.reactions?.filter(reaction => reaction.mine).map(reaction => reaction.key);

  const extras = (message: ChatMessage) => (
    <>
      <span style={{ position: "absolute", "inset-block-start": "var(--hx-space-1)", "inset-inline-end": "var(--hx-space-1)" }}>
        <ChatReactionTrigger
          messageId={message.id}
          translate={translateReactions}
          expanded={reactions.activeMessageId() === message.id}
          onOpen={reactions.open}
        />
      </span>
      <ChatReactionRow
        messageId={message.id}
        reactions={message.reactions}
        translate={translateReactions}
        onReact={own.onReact}
        onUnreact={own.onUnreact}
      />
    </>
  );

  return (
    <div {...reactions.handlers()}>
      <ChatThread avatar={castAvatar} {...threadProps} renderExtras={extras} />
      <Show when={reactions.active()}>
        {active => (
          <ChatReactionOverlay
            messageId={active().messageId}
            anchor={active().anchor}
            boundary={active().anchor.closest<HTMLElement>(".hx-chat-thread__viewport") ?? undefined}
            returnFocusTo={active().trigger}
            quickOptions={quickReactionOptions}
            options={moreReactionOptions}
            selected={selected(active().messageId)}
            translate={translateReactions}
            onReact={(messageId, key) => own.onReact?.(messageId, key)}
            onUnreact={own.onUnreact}
            onClose={reactions.close}
          />
        )}
      </Show>
    </div>
  );
}
