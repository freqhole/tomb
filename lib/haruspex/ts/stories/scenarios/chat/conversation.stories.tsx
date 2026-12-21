import { ChatComposer, ChatConversationHeader, ChatMessageList, type ChatComposerProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { nancyMessages, sluggoMessages, translateComposer, translateMessages } from "../../components/chat/fixtures";

interface ConversationArgs {
  nancyDraft: string;
  sluggoDraft: string;
  "nancy.composer.onDraftChange": NonNullable<ChatComposerProps["onDraftChange"]>;
  "nancy.composer.onSend": NonNullable<ChatComposerProps["onSend"]>;
  "sluggo.composer.onDraftChange": NonNullable<ChatComposerProps["onDraftChange"]>;
  "sluggo.composer.onSend": NonNullable<ChatComposerProps["onSend"]>;
}

const stack = { display: "grid", gap: "var(--hx-space-2)" };

const meta = {
  title: "Scenarios/Chat/Conversation",
  parameters: {
    docs: { description: { story: "nancy and sluggo see different points in the same conversation. drafts are editable; send and queue only log actions, without changing either message list." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage", "peer.presence"] },
  },
  args: {
    nancyDraft: "meet you at the swap.",
    sluggoDraft: "i found another tape.",
    "nancy.composer.onDraftChange": fn(),
    "nancy.composer.onSend": fn(),
    "sluggo.composer.onDraftChange": fn(),
    "sluggo.composer.onSend": fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs<ConversationArgs>();
    return (
      <Stage ariaLabel="two views of a conversation">
        <Pane name="nancy">
          <div style={stack}>
            <ChatConversationHeader name="sluggo" presence="offline" />
            <ChatMessageList groups={nancyMessages} translate={translateMessages} />
            <ChatComposer
              draft={args.nancyDraft}
              state="ready"
              translate={translateComposer}
              onDraftChange={draft => {
                args["nancy.composer.onDraftChange"](draft);
                updateArgs({ nancyDraft: draft });
              }}
              onSend={args["nancy.composer.onSend"]}
            />
          </div>
        </Pane>
        <Pane name="sluggo">
          <div style={stack}>
            <ChatConversationHeader name="nancy" presence="online" />
            <ChatMessageList groups={sluggoMessages} translate={translateMessages} />
            <ChatComposer
              draft={args.sluggoDraft}
              state="offline"
              translate={translateComposer}
              onDraftChange={draft => {
                args["sluggo.composer.onDraftChange"](draft);
                updateArgs({ sluggoDraft: draft });
              }}
              onSend={args["sluggo.composer.onSend"]}
            />
          </div>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<ConversationArgs>;

export default meta;
export const Static: StoryObj<typeof meta> = { name: "two sides of a conversation" };
