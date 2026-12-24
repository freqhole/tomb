import { ChatComposer, ChatConversationHeader, type ChatMessage } from "@freqhole/haruspex/solid/ui";
import { createSignal, For, onCleanup, Show } from "solid-js";
import { people } from "../../_data/cast";
import { at, byDay, own, reactionKeys, theirs } from "../../components/chat/fixtures";
import { ReactionThread } from "../../components/chat/reaction-thread";

const friends = ["sluggo", "fritzi", "rollo", "irma", "butch", "oona", "phil"] as const;
type Friend = typeof friends[number];
const reactions = [reactionKeys.heart, reactionKeys["thumbs up"], reactionKeys.laughing, reactionKeys.sparkles];
const replies: Record<Friend, string> = {
  sluggo: "sounds good, see you there",
  fritzi: "thanks, i'll bring it along",
  rollo: "great, let me know",
  irma: "perfect, i'll add it to the list",
  butch: "",
  oona: "i'll share it with everyone",
  phil: "thanks, that works for me",
};
function seed(name: Friend, index: number): ChatMessage[] {
  return [
    theirs(`${name}-1`, people[name], at(13, 16, index), `hello nancy, ${name === "butch" ? "see you around" : "are you coming to the record swap?"}`),
    own(`${name}-2`, at(13, 16, index + 10), "yes, i'm looking forward to it"),
  ];
}

export function WelcomeConversations() {
  const [selected, setSelected] = createSignal<Friend>("sluggo");
  const [draft, setDraft] = createSignal("");
  const [messages, setMessages] = createSignal<Record<Friend, ChatMessage[]>>({
    sluggo: seed("sluggo", 0), fritzi: seed("fritzi", 1), rollo: seed("rollo", 2),
    irma: seed("irma", 3), butch: seed("butch", 4), oona: seed("oona", 5), phil: seed("phil", 6),
  });
  const counts: Record<Friend, number> = { sluggo: 0, fritzi: 0, rollo: 0, irma: 0, butch: 0, oona: 0, phil: 0 };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let sequence = 0;
  onCleanup(() => { for (const timer of timers) clearTimeout(timer); });
  const update = (name: Friend, change: (entries: ChatMessage[]) => ChatMessage[]) =>
    setMessages(current => ({ ...current, [name]: change(current[name]) }));
  const send = (text: string) => {
    const name = selected();
    const id = `welcome-message-${++sequence}`;
    const sentAt = Date.now();
    update(name, entries => [...entries, own(id, sentAt, text.trim())]);
    setDraft("");
    const respondWithMessage = counts[name]++ % 2 === 0;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (respondWithMessage) {
        update(name, entries => [...entries, theirs(`${id}-reply`, people[name], Date.now(), replies[name])]);
      } else {
        const key = reactions[Math.floor(Math.random() * reactions.length)];
        update(name, entries => entries.map(entry => entry.id === id
          ? { ...entry, reactions: [...(entry.reactions ?? []), { key, count: 1, mine: false, senders: [people[name].name] }] }
          : entry));
      }
    }, 500);
    timers.add(timer);
  };
  const react = (id: string, key: string, add: boolean) => {
    update(selected(), entries => entries.map(entry => {
      if (entry.id !== id) return entry;
      const existing = entry.reactions?.find(reaction => reaction.key === key);
      const rest = entry.reactions?.filter(reaction => reaction.key !== key) ?? [];
      const count = (existing?.count ?? 0) + (add ? 1 : -1);
      return { ...entry, reactions: count > 0 ? [...rest, { key, count, mine: add, senders: existing?.senders }] : rest };
    }));
  };
  return (
    <section class="sb-welcome__conversations" aria-label="sample conversations">
      <label class="hx-label">conversation
        <select value={selected()} onChange={event => {
          const name = friends.find(friend => friend === event.currentTarget.value);
          if (name) { setSelected(name); setDraft(""); }
        }}>
          <For each={friends}>{name => <option value={name}>{people[name].name}</option>}</For>
        </select>
      </label>
      <ChatConversationHeader name={people[selected()].name} presence={selected() === "butch" ? "offline" : "online"} />
      <ReactionThread conversationId={selected()} groups={byDay(messages()[selected()])}
        hasOlder={false} loadingOlder={false} onLoadOlder={() => {}}
        onReact={(id, key) => react(id, key, true)} onUnreact={(id, key) => react(id, key, false)} />
      <Show when={selected() === "butch"} fallback={
        <ChatComposer draft={draft()} state="ready" onDraftChange={setDraft} onSend={send} />
      }>
        <p>in this sample, butch has blocked nancy, so messages cannot be sent.</p>
      </Show>
    </section>
  );
}
