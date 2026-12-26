import { ChatThread, type ChatMessage, type ChatThreadProps } from "@freqhole/haruspex/solid/ui";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { people } from "../../_data/cast";
import { quickReactionOptions } from "./fixtures";

// gutter avatar from the cast, so nancy's own rows show her initial instead of the one from "you".
export const castAvatar = (message: ChatMessage) => {
  const person = Object.values(people).find(candidate => candidate.id === message.authorId);
  return person && <span class={`hx-avatar hx-avatar--${person.tone}`} aria-hidden="true">
    {person.picture
      ? <img src={person.picture} alt="" />
      : person.initials}
  </span>;
};

// the stories' thread with reaction chips, the quick strip and the emoji-picker subpath as the full picker.
export function ReactionThread(props: ChatThreadProps) {
  return <ChatThread showReactions quickReactions={quickReactionOptions} renderFullPicker={EmojiFullPicker} {...props} />;
}
