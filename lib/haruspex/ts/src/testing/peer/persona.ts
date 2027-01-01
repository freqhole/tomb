import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { FREQHOLE_ROLE_HIERARCHY, type FreqholeRole } from "../../permissions/index.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { LocalPeer, PeerAccessSnapshot } from "../../peer/api.js";
import {
  PeerAdminError, type AdminFailureReason, type AdminRequest, type GrantableAdminRole,
} from "../../peer/admin.js";
import type { ChatEvent, StoredChatMessage } from "../../peer/chat.js";
import { personaCommandNames } from "../world/world.generated.js";
import type { Clock, IdSource } from "../../peer/ports.js";
import { sentBy } from "./resource-host.js";
import { parseDuration } from "./scenario-duration.js";
import type { Persona } from "../world/persona.js";

type RequestDecision = "accept" | "decline" | "ignore";
type RequestPolicy = NonNullable<Persona["friendRequest"]> | { readonly answer: "ignore" };
type PersonaBehavior = NonNullable<Persona["chat"]>["behavior"];
type PersonaTrigger = NonNullable<NonNullable<Persona["chat"]>["triggers"]>[number];
export type PersonaAppAction = (args: Readonly<Record<string, string>>) => void | Promise<void>;
export interface PersonaCastMember {
  readonly name: string;
  readonly key: string;
  readonly persona: Persona;
}
export interface PersonaStartOptions {
  readonly appActions?: Readonly<Record<string, Readonly<Record<string, PersonaAppAction>>>>;
  readonly hostControls?: { pause(): void | Promise<void>; resume(): void | Promise<void> };
  readonly owner?: string;
  readonly cast?: readonly PersonaCastMember[];
  readonly director?: (author: PeerKey, target: string, command: string) => Promise<string | undefined>;
  // a pause on the persona's clock before each chat answer, like a person typing; scenarios answer at once.
  readonly replyAfterMs?: number;
}
type PersonaPeer = Pick<LocalPeer, "key" | "subscribe" | "respondToRequest" | "addFriend" | "manageFriend"> & {
  readonly invites?: Pick<LocalPeer["invites"], "redeem">;
  readonly access?: Pick<LocalPeer["access"], "knockForApp" | "respondToKnock" | "leaveApp">;
  readonly admin?: LocalPeer["admin"];
  snapshot(): Promise<{ readonly requests: {
    readonly incoming: readonly { readonly id: string; readonly status: string; readonly person: { readonly id: string; readonly name: string } }[];
    readonly outgoing: readonly { readonly status: string }[];
    readonly pendingCount: number;
  }; readonly access?: Pick<PeerAccessSnapshot, "knocksIn" | "knocksOut" | "joinedApps"> }>;
  readonly chat: Pick<LocalPeer["chat"], "subscribe" | "messages" | "send" | "react">;
  readonly profile: Pick<LocalPeer["profile"], "update">;
};
/** a requester named by cast name, peer key, or `all`. */
type Requester = "all" | { readonly name: string; readonly key?: PeerKey };

const words = (value: string) => value.match(/[\p{L}\p{N}_]+/gu)?.map((word) => word.toLowerCase()) ?? [];
/** compares names by their words, so `yard-01` matches `yard 01`. */
function sameName(left: string, right: string): boolean {
  const [a, b] = [words(left), words(right)];
  return a.length > 0 && a.length === b.length && a.every((word, index) => word === b[index]);
}
const roleOf = (text = "viewer") => Object.hasOwn(FREQHOLE_ROLE_HIERARCHY, text.toLowerCase())
  ? text.toLowerCase() as FreqholeRole : undefined;
const adminRefused = (error: unknown, ...reasons: AdminFailureReason[]) =>
  error instanceof PeerAdminError && reasons.includes(error.reason);
const answered = (approve: boolean, count: number) =>
  `i ${approve ? "approved" : "denied"} ${count} access request${count === 1 ? "" : "s"}.`;

/** the summary of asks still out and apps this peer joined, as in rust's `access_state`. */
function accessState(access: Pick<PeerAccessSnapshot, "knocksOut" | "joinedApps"> | undefined): string {
  const asks = access?.knocksOut.filter(({ status }) => status === "pending").length ?? 0;
  const apps = [...new Set(access?.joinedApps?.map(({ app }) => app))].sort();
  return `asks out ${asks}, joined apps ${apps.length ? apps.join(", ") : "none"}`;
}

export function start(
  peer: PersonaPeer, personaInput: Persona, clock: Clock, ids: IdSource, options: PersonaStartOptions = {},
) {
  const persona = personaInput;
  const owner = options.owner === undefined ? undefined : parsePeerKey(options.owner);
  if (owner && !owner.ok) throw new Error("invalid persona owner peer key");
  const cast = options.cast?.map(member => {
    const key = parsePeerKey(member.key);
    if (!key.ok) throw new Error("invalid persona cast peer key");
    return { ...member, key: key.peer_key };
  });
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
  const replyWork = new Map<string, () => void>();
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

  async function react(thread: string, message: string, emoji: string): Promise<void> {
    const result = await peer.chat.react(thread, message, emoji, true);
    if (!result.ok) throw new Error(`persona chat reaction failed: ${result.reason}: ${result.detail}`);
  }

  function commandReply(text: string): string {
    return `${persona.chat?.replies?.[0] ?? "okay"} ${text}`;
  }

  function modeName(behavior: PersonaBehavior | undefined): string {
    return behavior === "noReply" ? "noreply" : behavior ?? "none";
  }

  function policyName(policy: RequestPolicy | undefined): string {
    if (!policy) return "none";
    if (policy.answer === "ignore") return "ignore";
    if (policy.answer === "delayed") return `delayed ${policy.decision} after ${policy.after}`;
    return policy.answer;
  }

  function matchesWords(text: string, phrase: string): boolean {
    const wanted = words(phrase);
    const actual = words(text);
    return wanted.length > 0 && actual.some((_, index) =>
      wanted.every((word, offset) => actual[index + offset] === word),
    );
  }

  function matchesTrigger(text: string, trigger: PersonaTrigger): boolean {
    return trigger.match === "exact" ? trigger.phrase === text : matchesWords(text, trigger.phrase);
  }

  function requesterOf(text: string): Requester {
    if (text.toLowerCase() === "all") return "all";
    const parsed = parsePeerKey(text);
    return { name: text, key: cast?.find(({ name }) => sameName(name, text))?.key ?? (parsed.ok ? parsed.peer_key : undefined) };
  }

  const matchesRequest = (from: Requester, request: AdminRequest) => from === "all" ||
    (from.key !== undefined && (request.nodeId === from.key || request.trust?.requesterIdentity === from.key)) ||
    sameName(request.name, from.name);

  /** the twin of rust's `host_access_command`: undefined when this peer doesn't administer the app. */
  async function hostAccessCommand(name: string, [app, ...rest]: readonly string[]): Promise<string | undefined> {
    const admin = await peer.admin?.({ kind: "app", id: app }).catch((error: unknown) => {
      if (adminRefused(error, "not_admin", "not_found", "not_implemented")) return undefined;
      throw error;
    });
    if (!admin) return undefined;
    if (name === "/approve-access" && (rest.length === 1 || rest.length === 2) || name === "/deny-access" && rest.length === 1) {
      const approve = name === "/approve-access";
      const role = roleOf(rest[1]);
      if (!role) return "i couldn't use that role.";
      const from = requesterOf(rest[0]);
      const matched = (await admin.requests.list(false)).filter((request) => matchesRequest(from, request));
      if (matched.length === 0) return "i don't have a matching access request.";
      for (const { id } of matched) {
        await admin.requests.decide(id, approve ? { kind: "accept", role: role as GrantableAdminRole } : { kind: "deny" });
      }
      return answered(approve, matched.length);
    }
    if (name === "/invite-link" && rest.length <= 2) {
      const [uses, roleText] = rest;
      if (uses !== undefined && !(/^\+?\d+$/u.test(uses) && Number(uses) <= 0xffffffff)) {
        return "i couldn't use that invite count.";
      }
      const role = roleOf(roleText);
      if (!role) return "i couldn't use that role.";
      const [code] = await admin.invites.generate({
        role: role as GrantableAdminRole, count: 1, expiresHours: 24, ...(uses !== undefined && { uses: Number(uses) }),
      }).catch((error: unknown) => {
        if (adminRefused(error, "invalid_options", "invalid_role")) return [];
        throw error;
      });
      return code ? `send this to a bot: /redeem-invite ${peer.key} ${app} ${code}` : "i couldn't make that invite.";
    }
    if (name === "/remove-member" && rest.length === 1) {
      const [member] = rest;
      const found = (await admin.members.list()).find((row) =>
        row.status === "active" && (row.id === member || sameName(row.name, member)));
      if (!found) return "i couldn't find that member.";
      return admin.members.remove(found.id).then(() => `i removed ${member} from ${app}.`, (error: unknown) => {
        if (adminRefused(error, "root_protected", "last_admin")) return `i can't remove ${member} from ${app}.`;
        throw error;
      });
    }
    return `i couldn't use ${name}.`;
  }

  /** answers app knocks on a peer with no admin writer for the app, the same selector as `answerKnock.from`. */
  async function answerKnocks(approve: boolean, app: string, fromText: string, role?: string): Promise<string> {
    const from = requesterOf(fromText);
    if (from !== "all" && from.key === undefined) return "i couldn't find that cast member or peer key.";
    const key = from === "all" ? undefined : from.key;
    const pending = (await peer.snapshot()).access?.knocksIn.filter((row) =>
      row.status === "pending" && row.metadata?.app === app && sentBy(row, key)) ?? [];
    if (pending.length === 0) return "i don't have a matching access request.";
    for (const { id } of pending) {
      const result = await peer.access?.respondToKnock(id, approve ? "accept" : "deny", approve && role ? { role } : {});
      if (!result?.ok) throw new Error(`persona knock answer failed: ${result ? `${result.reason}: ${result.detail}` : "no access"}`);
    }
    return answered(approve, pending.length);
  }

  /** runs an app host command here, through the host director, or on plain app knocks. */
  async function hostAccess(author: PeerKey, name: string, parts: readonly string[], text: string): Promise<string> {
    const [app, from, roleText] = parts;
    const hosted = await hostAccessCommand(name, parts);
    if (hosted !== undefined) return hosted;
    // a cast name would route the command back into a persona, not to an app host.
    if (options.director && !cast?.some(({ name: member }) => member.toLowerCase() === app.toLowerCase())) {
      const reply = await options.director(author, app, text);
      if (reply !== undefined) return reply;
    }
    if (name === "/invite-link" || name === "/remove-member") return `i don't manage ${app}.`;
    const approve = name === "/approve-access";
    if (parts.length !== 2 && !(approve && parts.length === 3)) return `i couldn't use ${name}.`;
    const role = roleText === undefined ? undefined : roleOf(roleText);
    if (roleText !== undefined && !role) return "i couldn't use that role.";
    return answerKnocks(approve, app, from, role);
  }

  async function commandReplyFor(author: PeerKey, text: string): Promise<string> {
    const [name, ...parts] = text.trim().split(/\s+/u);
    const commandName = personaCommandNames.find((candidate) => candidate === name);
    const enabled: readonly string[] = chat?.commands?.enabled ?? [];
    if (!commandName || !enabled.includes(commandName)) {
      return commandReply("i don't understand that command.");
    }
    if (chat?.commands?.scope === "owner" && (!owner?.ok || author !== owner.peer_key)) {
      return commandReply(`i can't verify who the admin is, so i won't run that command. your peer key is ${author}; start the cast with OWNER=<your key> to allow it.`);
    }

    let confirmation: string;
    switch (commandName) {
      case "/accept-next":
      case "/decline-next":
      case "/ignore-next":
        if (parts.length !== 0) {
          return commandReply(`i couldn't use ${name}.`);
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
          return commandReply("i couldn't use that delay.");
        }
        const current = nextRequest ?? persona.friendRequest;
        const decision = current?.answer === "delayed" ? current.decision
          : current?.answer === "accept" || current?.answer === "decline" ? current.answer : undefined;
        if (!decision) {
          return commandReply("i need an accept or decline answer before i can delay it.");
        }
        nextRequest = { answer: "delayed", decision, after: duration };
        confirmation = `i'll wait ${duration} before answering the next friend request.`;
        break;
      }
      case "/status": {
        const status = text.slice(name.length).trim();
        if (parts.length === 0 || !status) {
          return commandReply("i couldn't use that status.");
        }
        const result = await peer.profile.update({ status: { text: status } });
        if (!result.ok) throw new Error(`persona status update failed: ${result.reason}`);
        confirmation = "i updated my status.";
        break;
      }
      case "/mode": {
        if (parts.length !== 1) {
          return commandReply("i couldn't use that chat mode.");
        }
        const behavior: PersonaBehavior | undefined = parts[0] === "noreply" ? "noReply"
          : parts[0] === "reply" || parts[0] === "emoji" || parts[0] === "cycle" ? parts[0] : undefined;
        if (!behavior) {
          return commandReply("i couldn't use that chat mode.");
        }
        if (behavior === "reply" && !chat?.replies ||
            behavior === "emoji" && !chat?.reactions ||
            behavior === "cycle" && !chat?.replies && !chat?.reactions) {
          return commandReply("i don't have responses for that chat mode.");
        }
        chat = chat ? { ...chat, behavior } : undefined;
        confirmation = `i switched to ${parts[0]}.`;
        break;
      }
      case "/help":
        if (parts.length !== 0) {
          return commandReply("i couldn't use /help.");
        }
        confirmation = `i understand: ${enabled.join(", ")}.`;
        break;
      case "/reset":
        if (parts.length !== 0) {
          return commandReply("i couldn't use /reset.");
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
      case "/offline": {
        if (parts.length !== 1 || !parts[0]) {
          return commandReply("i couldn't use that offline duration.");
        }
        if (!options.hostControls) {
          return commandReply("my host can't pause me.");
        }
        try {
          parseDuration(parts[0]);
        } catch {
          return commandReply("i couldn't use that offline duration.");
        }
        const offlineReply = commandReply(`i'll be offline for ${parts[0]}.`);
        await options.hostControls.pause();
        scheduleHostResume(parts[0]);
        return offlineReply;
      }
      case "/online":
        if (parts.length !== 0) {
          return commandReply("i couldn't use /online.");
        }
        if (!options.hostControls) {
          return commandReply("my host can't bring me online.");
        }
        for (const cancel of hostResumeWork.values()) cancel();
        hostResumeWork.clear();
        await options.hostControls.resume();
        confirmation = "i'm back online.";
        break;
      case "/paint": {
        const name = text.slice("/paint".length).trim();
        const action = commandAction("paint");
        if (!name) return commandReply("i couldn't use that paint action.");
        if (!action) return commandReply("painting is not available yet.");
        await action({ name });
        confirmation = "i painted the wall.";
        break;
      }
      case "/share-wall": {
        const action = commandAction("share");
        if (parts.length !== 0) return commandReply("i couldn't use /share-wall.");
        if (!action) return commandReply("sharing is not available yet.");
        await action({});
        confirmation = "i shared the wall.";
        break;
      }
      case "/redeem-invite":
      case "/ask-access": {
        const [host, app, code] = parts;
        const redeem = commandName === "/redeem-invite";
        if (parts.length !== (redeem ? 3 : 2)) return commandReply(`i couldn't use ${name}.`);
        const authority = parsePeerKey(host);
        if (!authority.ok) return commandReply(redeem ? "i couldn't use that invite." : "i couldn't find that app host.");
        if (redeem) {
          // never echo an invite or pass an error containing its input to the host.
          const result = await peer.invites?.redeem({ authority: authority.peer_key, resource: app, code })
            .catch(() => undefined);
          confirmation = result?.status === "joined" ? "i joined the app." : "i couldn't redeem that invite.";
        } else {
          const result = await peer.access?.knockForApp(app, authority.peer_key, { kind: "resource", resourceId: app })
            .catch(() => undefined);
          confirmation = result?.ok ? "i asked for app access." : "i couldn't ask for app access.";
        }
        break;
      }
      case "/who": {
        if (parts.length !== 0) return commandReply("i couldn't use /who.");
        const members = [...(cast ?? [])].sort((a, b) => a.name.localeCompare(b.name));
        if (members.length === 0) return commandReply("cast information is not available.");
        confirmation = `cast: ${members.map(({ name: member, persona: memberPersona }) =>
          `${member} (mode ${modeName(memberPersona.chat?.behavior)}, friend requests ${policyName(memberPersona.friendRequest)})`,
        ).join("; ")}.`;
        break;
      }
      case "/requests": {
        if (parts.length !== 0) return commandReply("i couldn't use /requests.");
        const snapshot = await peer.snapshot();
        const pending = snapshot.requests.incoming.filter(({ status }) => status === "pending");
        confirmation = pending.length
          ? `pending friend requests: ${pending.map(({ person }) => person.name || person.id).join(", ")}.`
          : "there are no pending friend requests.";
        break;
      }
      case "/approve":
      case "/decline": {
        if (parts.length !== 1) return commandReply(`i couldn't use ${name}.`);
        const snapshot = await peer.snapshot();
        const pending = snapshot.requests.incoming.filter(({ status }) => status === "pending");
        const matches = parts[0] === "all" ? pending : pending.filter(({ person }) =>
          person.name.toLowerCase() === parts[0].toLowerCase(),
        );
        if (matches.length === 0) return commandReply("i don't have a matching pending friend request.");
        for (const request of matches) await respondToRequest(request.id, commandName === "/approve" ? "accept" : "decline");
        confirmation = `i ${commandName === "/approve" ? "approved" : "declined"} ${matches.length} friend request${matches.length === 1 ? "" : "s"}.`;
        break;
      }
      case "/send-request": {
        if (parts.length !== 1) return commandReply("i couldn't use /send-request.");
        const member = cast?.find(({ name: memberName }) =>
          memberName.toLowerCase() === parts[0].toLowerCase(),
        );
        const parsed = member ? undefined : parsePeerKey(parts[0]);
        const target = member?.key ?? (parsed?.ok ? parsed.peer_key : undefined);
        if (!target) return commandReply("i couldn't find that cast member or peer key.");
        const result = await peer.addFriend(target);
        if (!result.ok) return commandReply(`i couldn't send that friend request: ${"detail" in result ? result.detail : result.reason}.`);
        confirmation = `i sent a friend request to ${member?.name ?? target}.`;
        break;
      }
      case "/unfriend":
      case "/block": {
        const keep = commandName === "/unfriend" && parts.length === 2 && parts[1] === "keep";
        if (parts.length !== 1 && !keep) return commandReply(`i couldn't use ${name}.`);
        const member = cast?.find(({ name: memberName }) =>
          memberName.toLowerCase() === parts[0].toLowerCase(),
        );
        const parsed = member ? undefined : parsePeerKey(parts[0]);
        const target = member?.key ?? (parsed?.ok ? parsed.peer_key : undefined);
        if (!target) return commandReply("i couldn't find that cast member or peer key.");
        const result = commandName === "/block"
          ? await peer.manageFriend(target, "block")
          : await peer.manageFriend(target, "remove", keep ? "keep-chat" : undefined);
        if (!result.ok) return commandReply(`i couldn't use ${name}: ${"detail" in result ? result.detail : result.reason}.`);
        confirmation = `i ${commandName === "/block" ? "blocked" : "unfriended"} ${parts[0]}.`;
        break;
      }
      case "/approve-access":
      case "/deny-access":
      case "/invite-link":
      case "/remove-member":
        if (parts.length === 0) return commandReply(`i couldn't use ${name}.`);
        confirmation = await hostAccess(author, commandName, parts, text);
        break;
      case "/leave-app": {
        if (parts.length !== 2) return commandReply("i couldn't use /leave-app.");
        const authority = parsePeerKey(parts[0]);
        if (!authority.ok) return commandReply("i couldn't find that app host.");
        const result = await peer.access?.leaveApp(authority.peer_key, parts[1]).catch(() => undefined);
        confirmation = result?.ok ? `i left ${parts[1]}.` : `i couldn't leave ${parts[1]}.`;
        break;
      }
      case "/state": {
        if (parts.length !== 0) return commandReply("i couldn't use /state.");
        const snapshot = await peer.snapshot();
        const incoming = snapshot.requests.incoming.filter(({ status }) => status === "pending").length;
        const outgoing = snapshot.requests.outgoing.filter(({ status }) =>
          status === "pending" || status === "queued offline",
        ).length;
        confirmation = `state: mode ${modeName(chat?.behavior)}, next answer ${policyName(nextRequest ?? persona.friendRequest)}, pending incoming ${incoming}, outgoing ${outgoing}, ${accessState(snapshot.access)}.`;
        break;
      }
      case "/cast": {
        if (parts.length < 2) return commandReply("i couldn't use /cast.");
        const target = parts.shift()!;
        const member = cast?.find(({ name: memberName }) =>
          memberName.toLowerCase() === target.toLowerCase(),
        );
        if (!member) return commandReply("i don't know that cast member.");
        const nestedCommand = parts.join(" ");
        const normalizedCommand = nestedCommand.startsWith("/") ? nestedCommand : `/${nestedCommand}`;
        if (!options.director) return commandReply("my host can't route cast commands.");
        const result = await options.director(author, member.name, normalizedCommand);
        if (result === undefined) return commandReply(`i can't reach ${member.name} right now.`);
        confirmation = `${member.name} says: ${result}`;
        break;
      }
      default:
        return commandReply("i don't understand that command.");
    }
    return commandReply(confirmation);
  }

  async function command(thread: string, author: PeerKey, text: string): Promise<void> {
    await send(thread, await commandReplyFor(author, text));
  }

  function onMessage(event: ChatEvent): void {
    if (event.type !== "chat.message" || handledMessages.has(event.message)) return;
    handledMessages.add(event.message);
    const after = options.replyAfterMs ?? 0;
    if (after <= 0) return answer(event);
    const workId = ids.next("persona-reply");
    replyWork.set(workId, clock.schedule(UnixMillisSchema.parse(clock.now() + after), () => {
      replyWork.delete(workId);
      answer(event);
    }));
  }

  function answer(event: Extract<ChatEvent, { type: "chat.message" }>): void {
    runTask(async () => {
      const message = await findMessage(event);
      if (closed) return;
      if (!message || message.author === peer.key) return;
      if (message.text.startsWith("/")) {
        await command(event.thread, message.author, message.text);
        return;
      }
      const trigger = persona.chat?.triggers?.find((configured) => matchesTrigger(message.text, configured));
      if (trigger) {
        if ("reply" in trigger) await send(event.thread, trigger.reply);
        else await react(event.thread, event.message, trigger.reaction);
        return;
      }
      if (matchesWords(message.text, "help")) {
        await send(event.thread, await commandReplyFor(message.author, "/help"));
        return;
      }
      const current = chat;
      if (!current || current.behavior === "noReply") return;
      if (current.behavior === "emoji") {
        const emoji = current.reactions?.[0];
        if (emoji) await react(event.thread, event.message, emoji);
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
      else await react(event.thread, event.message, result.text);
    });
  }

  const cancelPeer = peer.subscribe(() => runTask(scanRequests));
  const cancelChat = peer.chat.subscribe(onMessage);
  if (options.appActions) {
    for (const use of persona.appUse ?? []) scheduleAppUse(use);
  }
  runTask(scanRequests);

  return {
    runCommand: commandReplyFor,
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
      for (const cancel of replyWork.values()) cancel();
      replyWork.clear();
      while (jobs.size > 0) await Promise.all(jobs);
      if (failures.length > 0) throw failures[0];
    },
  };
}
