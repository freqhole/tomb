import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import type { LocalPeer, OwnProfile, PeerResult, PresenceAudience, ProfilePatch, SettingsPatch } from "../../peer/api.js";
import type { AppRegistration, AppResult, PeerApps } from "../../peer/apps.js";
import type { OutboxFailure, OutboxResult } from "../../peer/outbox.js";
import { sharedGroups } from "../../panel/view-models/friend-detail.js";
import { filterFriendRequests } from "../../panel/view-models/friend-requests.js";
import { parseReachability } from "../../social/profile/reachability.js";
import { WireKnockScopeSchema } from "../../protocol/schema.js";
import { addressIdentity, cast, castAddressSigner, castByKey, isCastAddress } from "./cast.js";
import { groupScenarioView, isGroupCommand, runGroupScenario } from "./groups/adapter.js";
import { createChatScenario, isChatCommand, type SealedChatWorld } from "./chat/adapter.js";
import { createBackupScenario, createBackupStash, isBackupCommand } from "./backup/adapter.js";
import { createAppDataScenario, isAppDataCommand } from "./app-data.js";
import type { ChatHistorySeed } from "../../peer/core/chat/records.js";
import type { createProbe } from "./probe.js";
import { sentBy, type createFixtureResourceHost } from "./resource-host.js";
import { isRefusal, matchRefusal } from "./refusal.js";
import type { CastAddress, ScenarioPeer, ScenarioView } from "./types.js";
import type { AppConsent } from "../../peer/apps.js";
import type { KnockScope } from "../../knock/types.js";

function keyOf(value: unknown, device = false): PeerKey | undefined {
  if (typeof value !== "string") return undefined;
  if (isCastAddress(value)) return device ? castAddressSigner(value).key : cast[addressIdentity(value)].key;
  const parsed = parsePeerKey(value);
  return parsed.ok ? parsed.peer_key : undefined;
}

function nameOf(id: string): string {
  const parsed = parsePeerKey(id);
  return (parsed.ok ? castByKey(parsed.peer_key)?.name : undefined) ?? id;
}

type AccessResult = Awaited<ReturnType<LocalPeer["access"]["knock" | "respondToKnock"]>>;
function commandResult(result: PeerResult | AppResult | OutboxResult | AccessResult, refused?: unknown) {
  if (isRefusal(refused)) return matchRefusal(result, refused);
  if (result.ok) return result;
  return { ok: false as const, error: result.reason === "not_implemented" ? result.capability : result.detail };
}

const scenarioStatus = (status: string) => status === "declined" ? "rejected" : status;

export function createScenarioPeer<Name extends CastAddress>(
  name: Name, peer: LocalPeer, backupStash?: ReturnType<typeof createBackupStash>,
  dials: readonly string[] = [], probe?: ReturnType<typeof createProbe>,
  deviceName: (key: string) => string = nameOf,
  outboxFixture?: { failures: readonly OutboxFailure[]; now(): number },
  seedChat?: (history: ChatHistorySeed) => Promise<void>,
  sealedChat?: SealedChatWorld,
  resourceHost?: ReturnType<typeof createFixtureResourceHost>,
): ScenarioPeer<Name> {
  const chat = createChatScenario(peer, keyOf, nameOf, seedChat, sealedChat, castAddressSigner(name).key, deviceName);
  const backup = createBackupScenario(name, peer, keyOf, nameOf, backupStash);
  const appData = createAppDataScenario(peer, keyOf, nameOf, probe, resourceHost);
  // set by every change notice; `markNotified` clears it so a step can ask whether subscribers heard.
  let notified = false;
  peer.subscribe(() => { notified = true; });
  return {
    name,
    async run(command, args) {
      if (isGroupCommand(command)) return runGroupScenario(command, args, peer, keyOf, castAddressSigner(name), probe);
      if (isChatCommand(command)) return chat.run(command, args);
      if (isBackupCommand(command)) return backup.run(command, args);
      if (isAppDataCommand(command)) return appData.run(command, args);
      switch (command) {
        case "sync":
          await peer.idle();
          return { ok: true };
        case "markNotified":
          // let a notice already on its way land first, so only later changes count.
          await new Promise((resolve) => setTimeout(resolve, 0));
          notified = false;
          return { ok: true };
        case "resendRequest": {
          const to = keyOf(args.to);
          const request = (await peer.snapshot()).requests.outgoing.find((item) => item.person.id === to && item.outboxId);
          if (!request?.outboxId) return { ok: false, error: "no friend request to that peer" };
          return commandResult(await peer.outbox.retry(request.outboxId), args.refused);
        }
        case "knock": {
          const to = keyOf(args.to);
          if (!to) return { ok: false, error: "unknown knock recipient" };
          const scope = args.scope as KnockScope;
          const message = typeof args.message === "string" ? args.message : undefined;
          return commandResult(typeof args.app === "string" ? await peer.access.knockForApp(args.app, to, scope, message)
            : await peer.access.knock(to, scope, message), args.refused);
        }
        case "probeKnock": {
          const to = keyOf(args.to, true);
          if (!to || !probe) return { ok: false, error: "expected probe recipient" };
          return probe.send(to, "knock", undefined, {
            knockId: typeof args.wireId === "string" ? args.wireId : "fixture-knock",
            scope: WireKnockScopeSchema.parse(args.scope ?? { kind: "browse" }),
            app: typeof args.app === "string" ? args.app : undefined,
          });
        }
        case "answerKnock": {
          const from = args.from === undefined ? undefined : keyOf(args.from);
          if (args.from !== undefined && !from) return { ok: false, error: "unknown knock sender" };
          if (typeof args.app === "string" && resourceHost) {
            return commandResult(await resourceHost.answer(args.app, args, from), args.refused);
          }
          const knock = (await peer.snapshot()).access.knocksIn.find((row) => row.status === "pending" && sentBy(row, from));
          if (!knock) return { ok: false, error: "no pending knock" };
          return commandResult(await peer.access.respondToKnock(knock.id, args.decision as "accept" | "deny" | "ignore", {
            role: typeof args.role === "string" ? args.role : undefined,
            expiresAt: typeof args.expiresAt === "number" ? args.expiresAt : undefined,
          }), args.refused);
        }
        case "addMember":
        case "notifyAdded": {
          if (!resourceHost) return { ok: false, error: "peer hosts no fixture resources" };
          const app = String(args.app);
          const member = keyOf(args.member);
          if (!member) return { ok: false, error: "unknown member" };
          if (command === "addMember") {
            const added = resourceHost.addMember(app, member, args.role === "member" ? "member" : "viewer");
            if (!added.ok) return added;
          }
          const queued = await resourceHost.notifyAdded(app, member);
          return typeof args.queued === "boolean" && args.queued !== queued
            ? { ok: false, error: `expected queued ${String(args.queued)}, got ${String(queued)}` } : { ok: true };
        }
        case "probeAdded": {
          const to = keyOf(args.to);
          const device = keyOf(args.to, true);
          const claim = args.claim === undefined ? castAddressSigner(name).key : keyOf(args.claim);
          if (!to || !device || !claim || !probe) return { ok: false, error: "expected probe recipient and claim" };
          return probe.added(to, device, claim, String(args.app), outboxFixture?.now() ?? Date.now());
        }
        case "createInvite":
        case "removeMember": {
          if (!resourceHost) return { ok: false, error: "peer hosts no fixture resources" };
          const app = String(args.app);
          if (command === "removeMember") {
            const member = keyOf(args.member);
            return member ? resourceHost.removeMember(app, member) : { ok: false, error: "unknown member" };
          }
          return resourceHost.createInvite(app, String(args.code), args.role === "member" ? "member" : "viewer",
            typeof args.uses === "number" ? args.uses : 0, typeof args.ttlMs === "number" ? args.ttlMs : undefined);
        }
        case "redeemInvite": {
          const authority = keyOf(args.at);
          if (!authority) return { ok: false, error: "unknown invite authority" };
          const result = await peer.invites.redeem({ authority, resource: String(args.app), code: String(args.code) });
          const role = "role" in result ? result.role : undefined;
          return result.status === args.result && (args.role === undefined || role === args.role) ? { ok: true }
            : { ok: false, error: `expected invite ${JSON.stringify({ status: args.result, role: args.role })}, got ${JSON.stringify(result)}` };
        }
        case "leaveApp":
        case "checkAccess": {
          const authority = keyOf(args.at);
          if (!authority) return { ok: false, error: "unknown app authority" };
          if (command === "leaveApp") return commandResult(await peer.access.leaveApp(authority, String(args.app)), args.refused);
          const result = await peer.access.checkAppAccess(authority, String(args.app));
          return result === args.result ? { ok: true } : { ok: false, error: `expected access ${String(args.result)}, got ${result}` };
        }
        case "requestConsent":
          return commandResult(await peer.apps.request(String(args.app), args.scopes as Parameters<AppConsent["request"]>[1],
            typeof args.reason === "string" ? args.reason : "fixture"));
        case "answerConsent": {
          const request = (await peer.snapshot()).access.consent.find(({ app }) => app === args.app);
          if (!request) return { ok: false, error: "no pending consent request" };
          return commandResult(args.decision === "decline" ? await peer.apps.decline(request.id)
            : await peer.apps.grant(request.id, { access: args.decision as "full" | "read-only",
              ...(typeof args.ttlMs === "number" && outboxFixture ? { expiresAt: outboxFixture.now() + args.ttlMs } : {}) }));
        }
        case "revokeConsent":
          return commandResult(await peer.apps.revoke(String(args.app)));
        case "setAppActivity":
          return commandResult(await peer.apps.setActivity(String(args.app), args.enabled === true));
        case "setAppStatus": {
          const result = await peer.as(String(args.app)).setStatus(args.status as Parameters<ReturnType<LocalPeer["as"]>["setStatus"]>[0]);
          const actual = result.ok ? "allow" : "decision" in result ? result.decision : result.reason;
          return actual === args.decision ? { ok: true } : { ok: false, error: `expected ${String(args.decision)}, got ${actual}` };
        }
        case "readDataset":
        case "readExt":
        case "writeExt": {
          const scoped = peer.as(String(args.app));
          const result = command === "readDataset" ? await scoped.readDataset(String(args.name))
            : command === "readExt" ? await scoped.readExt(String(args.namespace))
            : await scoped.writeExt(String(args.namespace), args.value);
          const actual = result.ok ? "allow" : "decision" in result ? result.decision : result.reason;
          if (command === "readExt" && result.ok && Object.hasOwn(args, "value") &&
              (!("value" in result) || result.value !== args.value)) return { ok: false, error: "unexpected extension data" };
          return actual === args.decision ? { ok: true } : { ok: false, error: `expected ${String(args.decision)}, got ${actual}` };
        }
        case "enqueueOutbox": {
          const to = keyOf(args.to);
          if (!to || typeof args.id !== "string" || !outboxFixture) return { ok: false, error: "expected outbox id and target" };
          return commandResult(await peer.outbox.enqueue({
            id: args.id, kind: "test-request", target: to, payloadRef: args.id,
            ...(typeof args.ttlMs === "number" ? { expiresAt: outboxFixture.now() + args.ttlMs } : {}),
          }), args.refused);
        }
        case "retryOutbox":
        case "cancelOutbox":
          if (typeof args.id !== "string") return { ok: false, error: "expected outbox id" };
          return commandResult(await peer.outbox[command === "retryOutbox" ? "retry" : "cancel"](args.id), args.refused);
        case "registerApp":
          {
            const app = args.app as AppRegistration;
            const relay = app.relay === undefined ? undefined : { key: app.relay.key };
            return commandResult(await peer.apps.register({
              id: app.id, name: app.name,
              ...(app.description === undefined ? {} : { description: app.description }),
              ...(app.icon === undefined ? {} : { icon: app.icon }),
              ...(app.visibility === undefined ? {} : { visibility: app.visibility }),
              ...(relay === undefined ? {} : { relay }),
            }), args.refused);
          }
        case "updateApp":
          return commandResult(await peer.apps.update(args.id as string, args.patch as Parameters<PeerApps["update"]>[1]), args.refused);
        case "removeApp":
          return commandResult(await peer.apps.remove(args.id as string), args.refused);
        case "probe": {
          const to = keyOf(args.to, true);
          if (probe === undefined || to === undefined) return { ok: false, error: "probe requires a known target" };
          return probe.send(to, args.message, args.frames);
        }
        case "addFriend": {
          const to = keyOf(args.to);
          if (to === undefined) return { ok: false, error: "unknown peer for to" };
          return commandResult(await peer.addFriend(to, typeof args.introduction === "string" ? args.introduction : undefined), args.refused);
        }
        case "acceptRequest":
        case "declineRequest":
        case "ignoreRequest": {
          const from = keyOf(args.from);
          const request = (await peer.snapshot()).requests.incoming.find(
            (item) => item.person.id === from && item.status === "pending",
          );
          if (!request) return { ok: false, error: "no pending request from that peer" };
          const action = command === "acceptRequest" ? "accept" : command === "declineRequest" ? "decline" : "ignore";
          return commandResult(await peer.respondToRequest(request.id, action), args.refused);
        }
        case "block":
        case "removeFriend":
        case "unblock": {
          const target = keyOf(args.peer);
          if (target === undefined) return { ok: false, error: "unknown peer for peer" };
          if (command === "unblock") return commandResult(await peer.unblock(target));
          if (command === "block") return commandResult(await peer.manageFriend(target, "block"));
          return commandResult(await peer.manageFriend(target, "remove", args.deleteConversation === false ? "keep-chat" : undefined));
        }
        case "setAlias":
        case "addTag":
        case "removeTag": {
          const target = keyOf(args.peer);
          if (target === undefined) return { ok: false, error: "unknown peer for peer" };
          const value = command === "setAlias" ? args.alias : args.tag;
          if (value !== undefined && value !== null && typeof value !== "string") return { ok: false, error: "expected text" };
          const action = command === "setAlias" ? "alias" : command === "addTag" ? "tag" : "untag";
          return commandResult(await peer.manageFriend(target, action, value ?? undefined), args.refused);
        }
        case "setPresenceAudience":
          return commandResult(await peer.setPresenceAudience(args.audience as PresenceAudience));
        case "setReachability":
          return commandResult(await peer.setReachability(parseReachability(args.reachability)));
        case "setRelayUse": {
          if (typeof args.app !== "string" || (args.use !== "use" && args.use !== "off")) {
            return { ok: false, error: "invalid relay use command" };
          }
          return commandResult(await peer.apps.setRelayUse(args.app, args.use), args.refused);
        }
        case "updateSettings": {
          const result = await peer.settings.update(args.patch as SettingsPatch);
          const reason = result.ok ? undefined : result.reason;
          return reason === args.refused ? { ok: true } : { ok: false, error: `expected ${String(args.refused)}, got ${String(reason)}` };
        }
        case "setProfile": {
          const result = await peer.profile.update(args.patch as ProfilePatch);
          const error = result.ok ? undefined : result.reason === "invalid_profile" ? result.error : result.reason;
          return error === args.refused ? { ok: true } : { ok: false, error: `expected ${String(args.refused)}, got ${String(error)}` };
        }
        case "probeProfile": {
          const to = keyOf(args.to, true);
          if (probe === undefined || to === undefined) return { ok: false, error: "probeProfile requires a known target" };
          return probe.profile(to);
        }
        case "probeRelay": {
          const to = keyOf(args.to, true);
          if (probe === undefined || to === undefined) return { ok: false, error: "probeRelay requires a known target" };
          const target = args.target === undefined ? undefined : keyOf(args.target, true);
          if (args.target !== undefined && target === undefined) return { ok: false, error: "unknown relay target" };
          const thenTarget = args.thenTarget === undefined ? undefined : keyOf(args.thenTarget, true);
          if (args.thenTarget !== undefined && thenTarget === undefined) return { ok: false, error: "unknown relay target" };
          return probe.relay(to, target === undefined ? args.message : { ...(args.message as object), target },
            thenTarget === undefined ? args.then : { ...(args.then as object), target: thenTarget });
        }
        default: return { ok: false, error: `unknown command: ${command}` };
      }
    },
    async view() {
      // the facade tells subscribers on the next task, so a notice may still be on its way.
      if (!notified) await new Promise((resolve) => setTimeout(resolve, 0));
      const { friends, blocked, requests, presence, reachability, settings, limits, findings, versionNotices, groups, outbox, access, inbox } = await peer.snapshot();
      const { status } = await peer.profile.get();
      const page = outboxFixture && await peer.outbox.list();
      const apps = await peer.apps.list();
      const incoming = (model: typeof requests) => model.incoming.map((request) => ({
        from: nameOf(request.person.id), status: scenarioStatus(request.status), expiresAt: request.expiresAt ?? null,
        relayed: request.relayed === true, sharedApps: request.sharedApps ?? null,
        mutualFriends: request.mutualFriends ?? null,
      })).sort((a, b) => a.from.localeCompare(b.from));
      const edges: ScenarioView["friends"][number][] = [
        ...friends.groups.flatMap((group) => group.friends.map(
          (friend) => ({
            peer: nameOf(friend.person.id),
            status: "accepted" as const,
            name: friend.person.name,
            alias: friend.alias ?? null,
            tags: friend.tags ?? [],
            presence: friend.presence,
            lastSeen: friend.lastSeenAt ?? null,
            sharedGroups: sharedGroups(groups, friend.person.id).map((group) => group.name),
          }),
        )),
        ...blocked.map((person) => ({ peer: nameOf(person.id), status: "blocked" as const })),
      ];
      return {
        access: {
          knocksIn: access.knocksIn.map(({ status }) => status),
          knocksOut: access.knocksOut.map(({ status }) => status),
          pendingApps: access.consent.map(({ app }) => app),
          grantedApps: access.appGrants.map(({ app }) => app),
          inboxKnocks: inbox.byKind.knock?.unread ?? 0,
          inboxOutcomes: inbox.byKind["knock-outcome"]?.unread ?? 0,
          inboxAdded: inbox.byKind["app-added"]?.unread ?? 0,
          joinedApps: (access.joinedApps ?? []).map(({ authority, app }) => ({ authority: nameOf(authority), app })),
          ...(resourceHost && { resourceRoles: resourceHost.roles(nameOf) }),
        },
        profile: { status } satisfies Pick<OwnProfile, "status">,
        apps: apps.ok ? apps.value : undefined,
        appData: appData.view(findings),
        friends: edges.sort((a, b) => a.peer.localeCompare(b.peer)),
        groups: groupScenarioView(groups, nameOf, probe?.readAvatar()),
        chat: await chat.view(),
        backup: await backup.view(),
        outbox: outboxFixture && page && {
          ...outbox, items: page.items.map(({ id, kind, status, target, attempts, nextAttemptAt, lastError }) => ({
            id, kind, status, target: nameOf(target), attempts, lastError,
            nextInMs: nextAttemptAt === null ? null : nextAttemptAt - outboxFixture.now(),
          })),
          failures: outboxFixture.failures.map(({ kind, action, item }) => ({ kind, action, id: item.id })),
        },
        requests: {
          incoming: incoming(requests),
          open: incoming(filterFriendRequests(requests)),
          handled: incoming(filterFriendRequests(requests, true)),
          outgoing: requests.outgoing.map((request) => ({
            to: nameOf(request.person.id), status: scenarioStatus(request.status), expiresAt: request.expiresAt ?? null,
            ...(request.delivery && { delivery: request.delivery }),
          })).sort((a, b) => a.to.localeCompare(b.to)),
        },
        notified,
        audience: presence.audience,
        reachability,
        settings,
        limits,
        probe: probe?.read(),
        profileReply: probe?.readProfile(),
        relayReply: probe?.readRelay(),
        findings: findings.map((item) => item.code),
        requestsSuppressed: findings.find((item) => item.code === "requests_suppressed")?.count ?? 0,
        versionNotices: Object.entries(versionNotices).map(([id, notice]) => ({ peer: nameOf(id), ...notice })),
        dials: dials.reduce<Record<string, number>>((counts, to) => {
          const target = deviceName(to);
          counts[target] = (counts[target] ?? 0) + 1;
          return counts;
        }, {}),
      };
    },
    restart: () => peer.restart(),
    idle: () => peer.idle(),
  };
}
