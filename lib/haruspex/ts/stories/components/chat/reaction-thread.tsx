import { ChatThread, type ChatThreadProps } from "@freqhole/haruspex/solid/ui";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { quickReactionOptions } from "./fixtures";

// the stories' thread with reaction chips, the quick strip and the emoji-picker subpath as the full picker.
export function ReactionThread(props: ChatThreadProps) {
  return <ChatThread showReactions quickReactions={quickReactionOptions} renderFullPicker={EmojiFullPicker} {...props} />;
}
