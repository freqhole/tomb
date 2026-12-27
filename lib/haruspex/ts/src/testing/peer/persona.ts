import type { PeerKey } from "../../identity/index.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { LocalPeer } from "../../peer/api.js";
import type { ChatEvent, StoredChatMessage } from "../../peer/chat.js";
import { personaCommandNames } from "../../peer/bootstrap/world/world.generated.js";
import type { Clock, IdSource } from "../../peer/ports.js";
import { parseDuration } from "../../peer/scenario-duration.js";
import type { Persona } from "../../peer/bootstrap/world/persona.js";

type RequestDecision = "accept" | "decline" | "ignore";
type RequestPolicy = NonNullable<Persona["friendRequest"]> | { readonly answer: "ignore" };
type PersonaBehavior = NonNullable<Persona["chat"]>["behavior"];
export type PersonaAppAction = (args: Readonly<Record<string, string>>) => void | Promise<void>;
export interface PersonaStartOptions {
  readonly appActions?: Readonly<Record<string, Readonly<Record<string, PersonaAppAction>>>>;
  readonly hostControls?: { pause(): void | Promise<void>; resume(): void | Promise<void> };
  readonly owner?: PeerKey;
}
type PersonaPeer = Pick<LocalPeer, "key" | "subscribe" | "respondToRequest"> & {
  snapshot(): Promise<{ readonly requests: { readonly incoming: readonly { readonly id: string; readonly status: string }[] } }>;
  readonly chat: Pick<LocalPeer["chat"], "subscribe" | "messages" | "send">;
  readonly profile: Pick<LocalPeer["profile"], "update">;
};

export function start(
  peer: PersonaPeer, personaInput: Persona, clock: Clock, ids: IdSource, options: PersonaStartOptions = {},
) {
  const persona = personaInput;
  for (const use of persona.appUse ?? []) {
    if (options.appActions && !options.appActions[use.app]?.[use.action]) {
      throw new Error(`unknown persona app action: ${use.app}.${use.action}`);
    }
  }
  let chat = persona.chat;
  let nextRequest: RequestPolicy | undefined;
  let closed = false;
  const handledRequests = new Set<string>();
  const handledMessages = new Set<string>();
  const requestWork = new Map<string, () => void>();
  const appUseWork = new Map<string, () => void>();
  const hostResumeWork = new Map<string, () => void>();
  const jobs = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const counters = new Map<string, number>();

  function runTask(task: () => Promise<void>): void {
    if (closed) return;
    let job: Promise<void>;
    job = Promise.resolve().then(task).catch((error: unknown) => {
      failures.push(error);
    }).finally(() => jobs.delete(job));
    jobs.add(job);
  }

  async function send(thread: string, text: string): Promise<void> {
    const result = await peer.chat.send(thread, { text });
    if (!result.ok) throw new Error(`persona chat reply failed: ${result.reason}: ${result.detail}`);
  }

  async function respondToRequest(requestId: string, decision: RequestDecision): Promise<void> {
    const result = await peer.respondToRequest(requestId, decision);
    if (!result.ok) {
      const detail = "detail" in result ? result.detail : result.capability;
      throw new Error(`persona request response failed: ${result.reason}: ${detail}`);
    }
  }

  function policyForNextRequest(): RequestPolicy | undefined {
    const override = nextRequest;
    nextRequest = undefined;
    return override ?? persona.friendRequest;
  }

  async function scanRequests(): Promise<void> {
    const snapshot = await peer.snapshot();
    if (closed) return;
    for (const request of snapshot.requests.incoming) {
      if (closed) return;
      if (request.status !== "pending" || handledRequests.has(request.id)) continue;
      handledRequests.add(request.id);
      const policy = policyForNextRequest();
      if (!policy || policy.answer === "never") continue;
      if (policy.answer !== "delayed") {
        await respondToRequest(request.id, policy.answer);
        continue;
      }
      const workId = ids.next("persona-request");
      const at = UnixMillisSchema.parse(clock.now() + parseDuration(policy.after));
      const cancel = clock.schedule(at, () => {
        requestWork.delete(workId);
        runTask(async () => {
          if (closed) return;
          const current = (await peer.snapshot()).requests.incoming.find(({ id }) => id === request.id);
          if (current?.status === "pending") await respondToRequest(request.id, policy.decision);
        });
      });
      requestWork.set(workId, cancel);
    }
  }

  async function findMessage(event: Extract<ChatEvent, { type: "chat.message" }>): Promise<StoredChatMessage | undefined> {
    const history = peer.chat.messages(event.thread);
    let before;
    const cursors = new Set<string>();
    do {
      const page = await history.before(before, 100);
      const found = page.items.find(({ id }) => id === event.message);
      if (found) return found;
      before = page.next;
      if (before) {
        const key = `${before.at}:${before.id}`;
        if (cursors.has(key)) return undefined;
        cursors.add(key);
      }
    } while (before);
    return undefined;
  }

  function appAction(appId: string, actionName: string): PersonaAppAction | undefined {
    return options.appActions?.[appId]?.[actionName];
  }

  function commandAction(actionName: string): PersonaAppAction | undefined {
    const matches = Object.values(options.appActions ?? {}).flatMap((actions) =>
      actions[actionName] ? [actions[actionName]] : [],
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  function scheduleAppUse(use: NonNullable<Persona["appUse"]>[number]): void {
    const handler = appAction(use.app, use.action);
    if (!handler) throw new Error(`unknown persona app action: ${use.app}.${use.action}`);
    const workId = ids.next("persona-app-use");
    const at = UnixMillisSchema.parse(clock.now() + parseDuration(use.every));
    const cancel = clock.schedule(at, () => {
      appUseWork.delete(workId);
      runTask(async () => {
        if (closed) return;
        await handler({});
        if (!closed) scheduleAppUse(use);
      });
    });
    appUseWork.set(workId, cancel);
  }

  function scheduleHostResume(after: string): void {
    for (const cancel of hostResumeWork.values()) cancel();
    hostResumeWork.clear();
    const workId = ids.next("persona-host-resume");
    const at = UnixMillisSchema.parse(clock.now() + parseDuration(after));
    const cancel = clock.schedule(at, () => {
      hostResumeWork.delete(workId);
      runTask(async () => {
        if (!closed) await options.hostControls?.resume();
      });
    });
    hostResumeWork.set(workId, cancel);
  }

  // needs: peer.reactions
  async function reactOrSend(thread: string, emoji: string): Promise<void> {
    await send(thread, emoji);
  }

  function commandReply(text: string): string {
    return `${persona.chat?.replies?.[0] ?? "okay"} ${text}`;
  }

  async function command(thread: string, author: PeerKey, text: string): Promise<void> {
    const [name, ...parts] = text.trim().split(/\s+/u);
    const commandName = personaCommandNames.find((candidate) => candidate === name);
    const enabled: readonly string[] = chat?.commands?.enabled ?? [];
    if (!commandName || !enabled.includes(commandName)) {
      await send(thread, commandReply("i don't understand that command."));
      return;
    }
    if (chat?.commands?.scope === "owner" && (!options.owner || author !== options.owner)) {
      await send(thread, commandReply("i can't verify who owns me, so i won't run that command."));
      return;
    }

    let confirmation: string;
    switch (commandName) {
      case "/accept-next":
      case "/decline-next":
      case "/ignore-next":
        if (parts.length !== 0) {
          await send(thread, commandReply(`i couldn't use ${name}.`));
          return;
        }
        nextRequest = {
          answer: commandName === "/accept-next" ? "accept" : commandName === "/decline-next" ? "decline" : "ignore",
        };
        confirmation = `i'll apply ${commandName.slice(1)} to the next friend request.`;
        break;
      case "/delay": {
        const [duration] = parts;
        try {
          if (parts.length !== 1 || duration === undefined) throw new Error("expected one duration");
          parseDuration(duration);
        } catch {
          await send(thread, commandReply("i couldn't use that delay."));
          return;
        }
        const current = nextRequest ?? persona.friendRequest;
        const decision = current?.answer === "delayed" ? current.decision
          : current?.answer === "accept" || current?.answer === "decline" ? current.answer : undefined;
        if (!decision) {
          await send(thread, commandReply("i need an accept or decline answer before i can delay it."));
          return;
        }
        nextRequest = { answer: "delayed", decision, after: duration };
        confirmation = `i'll wait ${duration} before answering the next friend request.`;
        break;
      }
      case "/status": {
        const status = text.slice(name.length).trim();
        if (parts.length === 0 || !status) {
          await send(thread, commandReply("i couldn't use that status."));
          return;
        }
        const result = await peer.profile.update({ status: { text: status } });
        if (!result.ok) throw new Error(`persona status update failed: ${result.reason}`);
        confirmation = "i updated my status.";
        break;
      }
      case "/mode": {
        if (parts.length !== 1) {
          await send(thread, commandReply("i couldn't use that chat mode."));
          return;
        }
        const behavior: PersonaBehavior | undefined = parts[0] === "noreply" ? "noReply"
          : parts[0] === "reply" || parts[0] === "emoji" || parts[0] === "cycle" ? parts[0] : undefined;
        if (!behavior) {
          await send(thread, commandReply("i couldn't use that chat mode."));
          return;
        }
        if (behavior === "reply" && !chat?.replies ||
            behavior === "emoji" && !chat?.reactions ||
            behavior === "cycle" && !chat?.replies && !chat?.reactions) {
          await send(thread, commandReply("i don't have responses for that chat mode."));
          return;
        }
        chat = chat ? { ...chat, behavior } : undefined;
        confirmation = `i switched to ${parts[0]}.`;
        break;
      }
      case "/help":
        if (parts.length !== 0) {
          await send(thread, commandReply("i couldn't use /help."));
          return;
        }
        confirmation = `i understand: ${enabled.join(", ")}.`;
        break;
      case "/reset":
        if (parts.length !== 0) {
          await send(thread, commandReply("i couldn't use /reset."));
          return;
        }
        chat = persona.chat;
        nextRequest = undefined;
        counters.clear();
        for (const cancel of requestWork.values()) cancel();
        requestWork.clear();
        handledRequests.clear();
        runTask(scanRequests);
        confirmation = "i'm back to my persona.";
        break;
      case "/offline":
        if (parts.length !== 1 || !parts[0]) {
          await send(thread, commandReply("i couldn't use that offline duration."));
          return;
        }
        if (!options.hostControls) {
          await send(thread, commandReply("my host can't pause me."));
          return;
        }
        try {
          parseDuration(parts[0]);
        } catch {
          await send(thread, commandReply("i couldn't use that offline duration."));
          return;
        }
        await send(thread, commandReply(`i'll be offline for ${parts[0]}.`));
        await options.hostControls.pause();
        scheduleHostResume(parts[0]);
        return;
      case "/online":
        if (parts.length !== 0) {
          await send(thread, commandReply("i couldn't use /online."));
          return;
        }
        if (!options.hostControls) {
          await send(thread, commandReply("my host can't bring me online."));
          return;
        }
        for (const cancel of hostResumeWork.values()) cancel();
        hostResumeWork.clear();
        await options.hostControls.resume();
        confirmation = "i'm back online.";
        break;
      case "/paint": {
        const name = text.slice("/paint".length).trim();
        const action = commandAction("paint");
        if (!name || !action) {
          await send(thread, commandReply("i can't use that paint action."));
          return;
        }
        await action({ name });
        confirmation = "i painted the wall.";
        break;
      }
      case "/share-wall": {
        const action = commandAction("share");
        if (parts.length !== 0 || !action) {
          await send(thread, commandReply("i can't share the wall that way."));
          return;
        }
        await action({});
        confirmation = "i shared the wall.";
        break;
      }
      default:
        await send(thread, commandReply("i don't understand that command."));
        return;
    }
    await send(thread, commandReply(confirmation));
  }

  function onMessage(event: ChatEvent): void {
    if (event.type !== "chat.message" || handledMessages.has(event.message)) return;
    handledMessages.add(event.message);
    runTask(async () => {
      const message = await findMessage(event);
      if (closed) return;
      if (!message || message.author === peer.key) return;
      if (message.text.startsWith("/")) {
        await command(event.thread, message.author, message.text);
        return;
      }
      const trigger = persona.chat?.triggers?.find(({ phrase }) => phrase === message.text);
      if (trigger) {
        if ("reply" in trigger) await send(event.thread, trigger.reply);
        else await reactOrSend(event.thread, trigger.reaction);
        return;
      }
      const current = chat;
      if (!current || current.behavior === "noReply") return;
      if (current.behavior === "emoji") {
        const emoji = current.reactions?.[0];
        if (emoji) await reactOrSend(event.thread, emoji);
        return;
      }
      if (current.behavior === "reply") {
        const reply = current.replies?.[0];
        if (reply) await send(event.thread, reply);
        return;
      }
      const values = [
        ...(current.replies ?? []).map((text) => ({ kind: "reply" as const, text })),
        ...(current.reactions ?? []).map((text) => ({ kind: "reaction" as const, text })),
      ];
      const count = counters.get(current.behavior) ?? 0;
      counters.set(current.behavior, count + 1);
      const result = values[count % values.length];
      if (result.kind === "reply") await send(event.thread, result.text);
      else await reactOrSend(event.thread, result.text);
    });
  }

  const cancelPeer = peer.subscribe(() => runTask(scanRequests));
  const cancelChat = peer.chat.subscribe(onMessage);
  if (options.appActions) {
    for (const use of persona.appUse ?? []) scheduleAppUse(use);
  }
  runTask(scanRequests);

  return {
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      cancelPeer();
      cancelChat();
      for (const cancel of requestWork.values()) cancel();
      requestWork.clear();
      for (const cancel of appUseWork.values()) cancel();
      appUseWork.clear();
      for (const cancel of hostResumeWork.values()) cancel();
      hostResumeWork.clear();
      while (jobs.size > 0) await Promise.all(jobs);
      if (failures.length > 0) throw failures[0];
    },
  };
}
