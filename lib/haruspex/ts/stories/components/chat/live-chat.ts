import type { ChatMessage, ChatReaction } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup } from "solid-js";
import { people } from "../../_data/cast";
import { own, reactionKeys, theirs } from "./fixtures";

type Person = (typeof people)[keyof typeof people];

const REPLIES = [
  "ha, same",
  "wait, which tape?",
  "i can bring the spare deck",
  "saturday still works for me",
  "the hiss on side b is the best part",
  "who has the label maker",
  "see you at six",
  "doors are open, come in the side",
];
const FOLLOW_UPS = ["also", "never mind, found it", "ok one more thing", "and snacks"];
const REACTIONS = [reactionKeys.heart, reactionKeys["thumbs up"], reactionKeys.laughing, reactionKeys.fire, reactionKeys.eyes];

const DELIVER_MS = 600;
const RESPOND_MS = [700, 1800] as const;

export interface LiveChatOptions {
  // who may answer; nancy is the viewer and always sends.
  cast: readonly Person[];
  // the time of the newest message already shown; live messages continue from here.
  after: number;
  idPrefix?: string;
  // replaceable so play tests get the same outcome every run.
  random?: () => number;
  onStatus?(message: string): void;
}

// story-only stand-in for a busy conversation: nancy's messages go from pending to delivered, then, a moment later,
// someone may reply (sometimes twice in the same minute, sometimes with a picture), react to her message, or do nothing.
// reactions on any message, old or new, can be toggled through `react`.
export function createLiveChat(options: LiveChatOptions) {
  const random = options.random ?? Math.random;
  const prefix = options.idPrefix ?? "live";
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
  const [messages, setMessages] = createSignal<ChatMessage[]>([]);
  // message id to reaction key to the names of who reacted; layered over each message's own reactions.
  const [reactions, setReactions] = createSignal<Record<string, Record<string, readonly string[]>>>({});
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (delay: number, action: () => void) => {
    const timer = setTimeout(() => { timers.delete(timer); action(); }, delay);
    timers.add(timer);
  };
  onCleanup(() => { for (const timer of timers) clearTimeout(timer); });

  let count = 0;
  const pictures = new Set<string>();
  const nextAt = (gap: number) => Math.max(options.after, messages().at(-1)?.sentAt ?? 0) + gap;
  const add = (message: ChatMessage) => setMessages(list => [...list, message]);

  const toggle = (id: string, key: string, name: string, add: boolean, base?: readonly ChatReaction[]) => setReactions(all => {
    const current = all[id]?.[key] ?? base?.find(reaction => reaction.key === key)?.senders ?? [];
    const others = current.filter(sender => sender !== name);
    return { ...all, [id]: { ...all[id], [key]: add ? [...others, name] : others } };
  });

  const respond = (to: ChatMessage) => {
    const roll = random();
    if (roll < 0.5) {
      const person = pick(options.cast);
      const reply = theirs(`${prefix}${count++}`, person, nextAt(40 * 1000), pick(REPLIES));
      if (random() < 0.25) pictures.add(reply.id);
      add(reply);
      if (random() < 0.4) later(500, () => add(theirs(`${prefix}${count++}`, person, nextAt(5 * 1000), pick(FOLLOW_UPS))));
      options.onStatus?.(`${person.name} replied.`);
    } else if (roll < 0.8) {
      const reactors = options.cast.filter(() => random() < 0.5);
      for (const person of reactors.length ? reactors : [pick(options.cast)]) toggle(to.id, pick(REACTIONS), person.name, true);
      options.onStatus?.("someone reacted to your message.");
    } else {
      options.onStatus?.("nobody answered this time.");
    }
  };

  const send = (text: string) => {
    const message = own(`${prefix}${count++}`, nextAt(20 * 1000), text, { status: "pending" });
    add(message);
    later(DELIVER_MS, () => {
      setMessages(list => list.map(entry => entry.id === message.id ? { ...entry, status: "delivered" } : entry));
      options.onStatus?.("nancy's message was delivered.");
      later(RESPOND_MS[0] + random() * (RESPOND_MS[1] - RESPOND_MS[0]), () => respond(message));
    });
  };

  // applies reaction changes to any message, keeping its order of keys.
  const withReactions = (message: ChatMessage): ChatMessage => {
    const changed = reactions()[message.id];
    if (!changed) return message;
    const keys = [...new Set([...(message.reactions ?? []).map(reaction => reaction.key), ...Object.keys(changed)])];
    const merged = keys.flatMap((key): ChatReaction[] => {
      const senders = changed[key] ?? message.reactions?.find(reaction => reaction.key === key)?.senders ?? [];
      return senders.length ? [{ key, count: senders.length, mine: senders.includes(people.nancy.name), senders }] : [];
    });
    return { ...message, reactions: merged };
  };

  return {
    messages,
    send,
    hasPicture: (message: ChatMessage) => pictures.has(message.id),
    withReactions,
    react: (message: ChatMessage, key: string, add: boolean) => toggle(message.id, key, people.nancy.name, add, message.reactions),
  };
}

export type LiveChat = ReturnType<typeof createLiveChat>;
