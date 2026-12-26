import { ChatComposer, ChatConversationHeader, type ChatMessage } from "@freqhole/haruspex/solid/ui";
import { createMemo, createSignal } from "solid-js";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { byDay, groupedThread } from "../../components/chat/fixtures";
import { createLiveChat } from "../../components/chat/live-chat";
import { PlaceholderPicture } from "../../components/chat/placeholder-picture";
import { ReactionThread } from "../../components/chat/reaction-thread";

const seed = groupedThread.flatMap(day => day.messages);

// the record club group chat from nancy's side. after she sends, someone in the club may reply (sometimes with a
// picture), react, or stay quiet; replies and reactions are faked in the story.
export function GroupConversationScenario(props: {
  onStatus?: (message: string) => void;
  // replaceable so play tests get the same outcome every run.
  random?: () => number;
}) {
  const live = createLiveChat({
    cast: [people.irma, people.sluggo, people.fritzi, people.oona],
    after: seed.at(-1)?.sentAt ?? 0,
    idPrefix: "club",
    random: props.random,
    onStatus: message => props.onStatus?.(message),
  });
  const messages = createMemo(() => [...seed, ...live.messages()].map(live.withReactions));
  const react = (add: boolean) => (id: string, key: string) => {
    const message = messages().find(candidate => candidate.id === id);
    if (message) live.react(message, key, add);
    props.onStatus?.(`nancy ${add ? "added" : "removed"} a sample reaction.`);
  };
  const [draft, setDraft] = createSignal("");
  return (
    <Stage ariaLabel="nancy's group conversation">
      <Pane cast="nancy">
        <div style={{ display: "grid", gap: "var(--hx-space-2)", "--hx-chat-thread-height": "min(22rem, 55dvh)" }}>
          <ChatConversationHeader name="record club" presence="online" />
          <ReactionThread
            conversationId="record-club-live"
            self={people.nancy}
            groups={byDay(messages())}
            showReaderNames
            hasOlder={false}
            loadingOlder={false}
            onLoadOlder={() => {}}
            renderExtras={(message: ChatMessage) => live.hasPicture(message) ? <PlaceholderPicture seed={message.id} late /> : undefined}
            onReact={react(true)}
            onUnreact={react(false)}
          />
          <ChatComposer
            draft={draft()}
            state="ready"
            sealStatus="ready"
            onDraftChange={setDraft}
            onSend={value => {
              live.send(value.trim());
              setDraft("");
            }}
          />
        </div>
      </Pane>
    </Stage>
  );
}
