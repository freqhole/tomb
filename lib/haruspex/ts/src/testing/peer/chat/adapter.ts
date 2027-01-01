// chat scenario commands: `seedChat` writes local history straight into the store (never a
// transport), `sendMessage` and `openChat` answer `unavailable` without a seal, and `markRead` and
// `pageMessages` drive the read side. the view reports threads and the last page; in a sealed
// world (`chat/sealed.ts`) it adds the chat events seen and what crossed the wire, and
// `sendSealed` carries harness-written content through the sender's own seal.

import type { PeerKey } from "../../../identity/index.js";
import type { Peer } from "../../../peer/api.js";
import type { ChatCursor, ChatEvent, ChatPage, ChatResult } from "../../../peer/chat.js";
import type { ChatHistorySeed } from "../../../peer/core/chat/records.js";
import { id as chatId, pairThread } from "../../../peer/core/chat/content.js";
import { isRefusal, matchRefusal } from "../refusal.js";

/** the sealed chat operations and observations used by the scenario adapter. */
export interface SealedChatWorld {
  now(): number;
  sent(text: string): void;
  sendSealed(from: PeerKey, to: PeerKey, content: unknown, now: number): Promise<{ ok: true } | { ok: false; error: string }>;
  /** replays the device's kept chat content with a reader that also knows `future-text`. */
  upgrade(device: PeerKey): Promise<void>;
  /** the device's kept unknown chat content and waiting content per target. */
  backlog(device: PeerKey): Promise<{ unknown: number; targets: Readonly<Record<string, number>> }>;
  view(key: PeerKey): { events: ChatEvent[]; wire: { items: number; taken: number; plaintext: boolean; ticketsTraded: boolean } };
}

const commands = ["seedChat", "sendMessage", "reactMessage", "sendSealed", "upgradeChat", "openChat", "markRead", "pageMessages",
  "setChatContext", "muteChat"] as const;
type ChatScenarioCommand = typeof commands[number];

export function isChatCommand(command: string): command is ChatScenarioCommand {
  return commands.some((name) => name === command);
}

const error = (detail: string) => ({ ok: false as const, error: detail });
const ok = { ok: true as const };

function cursor(value: unknown): ChatCursor | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { at, id } = value as Record<string, unknown>;
  return typeof at === "number" && typeof id === "string" ? { at, id } : undefined;
}

export function createChatScenario(
  peer: Peer, keyOf: (value: unknown) => PeerKey | undefined, nameOf: (id: string) => string,
  seed?: (history: ChatHistorySeed) => Promise<void>, sealed?: SealedChatWorld,
  device: PeerKey = peer.key, deviceName: (id: string) => string = nameOf,
) {
  let page: ChatPage | undefined;
  const alerts = { sounds: 0, notifications: 0 };
  peer.subscribeEvents?.((event) => {
    if (event.type === "chat.sound") alerts.sounds++;
    if (event.type === "notification" && event.notification.kind === "chat-message") alerts.notifications++;
  });
  const check = (result: ChatResult | ChatResult<string>, refused: unknown) => isRefusal(refused) ? matchRefusal(result, refused)
    : result.ok ? ok : error(`${result.reason}: ${result.detail}`);

  async function run(command: ChatScenarioCommand, args: Readonly<Record<string, unknown>>) {
    let thread = String(args.thread);
    switch (command) {
      case "seedChat": {
        if (seed === undefined) return error("this world cannot seed chat history");
        const members = [peer.key, ...(Array.isArray(args.with) ? args.with : []).map((name) => keyOf(name))];
        if (members.some((key) => key === undefined)) return error("seedChat names an unknown member");
        const messages = (Array.isArray(args.messages) ? args.messages : []) as { from: string; text: string; at: number; nonce?: string }[];
        const conversation = members.length === 2 ? pairThread(members[0]!, members[1]!) : thread;
        await seed({
          thread: { threadId: conversation, members: members as PeerKey[], createdAt: Number(args.createdAt ?? messages[0]?.at ?? 0) },
          messages: messages.map(({ from, text, at, nonce }, index) => {
            const author = keyOf(from) ?? peer.key;
            const id = typeof nonce === "string" ? chatId(author, nonce) : `${thread}-${index + 1}`;
            return { id, author, sentAt: at, text, ...(author === peer.key && { status: "delivered" as const }) };
          }),
        });
        return ok;
      }
      case "sendMessage": {
        const friend = keyOf(args.with);
        if (friend) {
          const opened = await peer.chat.open(friend);
          if (!opened.ok) return check(opened, args.refused);
          thread = opened.value;
        }
        sealed?.sent(String(args.text));
        return check(await peer.chat.send(thread, { text: String(args.text),
          ...(typeof args.replyTo === "string" && { replyTo: args.replyTo }) }), args.refused);
      }
      case "reactMessage": {
        const friend = keyOf(args.with);
        if (friend) {
          const found = (await peer.chat.threads()).find(({ members }) => members.length === 1 && members[0] === friend);
          if (!found) return error("no chat thread with that peer");
          thread = found.id;
        }
        return check(await peer.chat.react(thread, String(args.message), String(args.key), args.on === true), args.refused);
      }
      case "sendSealed": {
        const to = keyOf(args.to);
        if (!sealed || !to) return error("sendSealed needs a sealed world and a known peer");
        const now = sealed.now();
        const content = (args.body ?? {
          v: 2, kind: "text", nonce: typeof args.nonce === "string" ? args.nonce : "00000000000000000000000000000001",
          at: typeof args.at === "number" ? args.at : now, text: typeof args.text === "string" ? args.text : "",
        }) as Record<string, unknown>;
        if (typeof content.text === "string" && content.text !== "") sealed.sent(content.text);
        const result = await sealed.sendSealed(device, to, content, now);
        const outcome = result.ok ? result : { ok: false, reason: result.error };
        if (isRefusal(args.refused)) return matchRefusal(outcome, args.refused);
        return result;
      }
      case "upgradeChat": {
        if (!sealed) return error("upgradeChat needs a sealed world");
        await sealed.upgrade(device);
        return ok;
      }
      case "openChat": {
        const friend = keyOf(args.with);
        return friend ? check(await peer.chat.open(friend), args.refused) : error("openChat needs a known friend");
      }
      case "markRead": {
        const [latest] = (await peer.chat.messages(thread).before(undefined, 1)).items;
        const upTo = args.upTo === "latest" ? latest && { at: latest.sentAt, id: latest.id } : cursor(args.upTo);
        return upTo ? check(await peer.chat.markRead(thread, upTo), args.refused) : error("markRead needs a cursor or latest");
      }
      case "setChatContext":
      case "muteChat": {
        const friend = keyOf(args.with);
        if (friend) {
          const found = (await peer.chat.threads()).find(({ members }) => members.length === 1 && members[0] === friend);
          if (!found) return error("no chat thread with that peer");
          thread = found.id;
        }
        if (command === "muteChat") return check(await peer.chat.mute(thread, args.on === true), args.refused);
        if (!peer.notifications) return error("notifications are unavailable");
        const context = { focused: args.focused === true, ...(friend || args.thread ? { thread } : {}) };
        const result = await peer.notifications.setContext(context);
        return result.ok ? ok : error(`${result.reason}: ${result.detail ?? ""}`);
      }
      case "pageMessages": {
        const friend = keyOf(args.with);
        if (friend) {
          const found = (await peer.chat.threads()).find(({ members }) => members.length === 1 && members[0] === friend);
          if (!found) return error("no chat thread with that peer");
          thread = found.id;
        }
        const limit = Number(args.limit ?? 50);
        const history = peer.chat.messages(thread);
        const from = (value: unknown) => value === "next" ? page?.next : cursor(value);
        const after = from(args.after);
        page = after ? await history.after(after, limit) : await history.before(from(args.before), limit);
        return ok;
      }
    }
  }

  async function view() {
    const { chat } = await peer.snapshot();
    const backlog = sealed && await sealed.backlog(device);
    return {
      threads: chat.threads.map(({ id, members, unread, muted, lastMessage, lastActivityAt }) => ({
        id, with: members.map(({ id: member }) => nameOf(member)), unread, muted, last: lastMessage?.text ?? null, lastActivityAt,
      })),
      unreadTotal: chat.unreadTotal,
      alerts: { ...alerts },
      sealed: chat.sealed.map(({ peer, state, devices, classicalOnly }) => ({
        with: nameOf(peer), state, devices: devices.map(deviceName), classicalOnly,
      })),
      ...(page && {
        page: {
          items: page.items.map(({ id, author, text, sentAt, status, heldBy, reply, reactions }) => ({
            id, from: nameOf(author), text, at: sentAt, status: status ?? null, heldBy: (heldBy ?? []).join(","),
            ...(reply && { reply }), reactions: reactions ?? [],
          })),
          // the page's order as one value, since an expected list matches in any order.
          texts: page.items.map(({ text }) => text).join(","),
          next: page.next ?? null,
        },
      }),
      ...(backlog && {
        unknown: backlog.unknown,
        waiting: Object.values(backlog.targets).reduce((sum, count) => sum + count, 0),
        waitingTargets: backlog.targets,
      }),
      ...(sealed?.view(device)),
    };
  }

  return { run, view };
}
