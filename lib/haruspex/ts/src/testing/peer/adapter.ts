import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import type { Peer, PeerResult, PresenceAudience, ProfilePatch, SettingsPatch } from "../../peer/api.js";
import { sharedGroups } from "../../panel/view-models/friend-detail.js";
import { parseReachability } from "../../social/profile/reachability.js";
import { addressIdentity, cast, castAddressSigner, castByKey, isCastAddress } from "./cast.js";
import { groupScenarioView, isGroupCommand, runGroupScenario } from "./groups/adapter.js";
import type { createProbe } from "./probe.js";
import { isRefusal, matchRefusal } from "./refusal.js";
import type { CastAddress, ScenarioPeer, ScenarioView } from "./types.js";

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

function commandResult(result: PeerResult, refused?: unknown) {
  if (isRefusal(refused)) return matchRefusal(result, refused);
  if (result.ok) return result;
  return { ok: false as const, error: result.reason === "not_implemented" ? result.capability : result.detail };
}

const scenarioStatus = (status: string) => status === "declined" ? "rejected" : status;

export function createScenarioPeer<Name extends CastAddress>(
  name: Name, peer: Peer, dials: readonly string[] = [], probe?: ReturnType<typeof createProbe>,
  deviceName: (key: string) => string = nameOf,
): ScenarioPeer<Name> {
  return {
    name,
    async run(command, args) {
      if (isGroupCommand(command)) return runGroupScenario(command, args, peer, keyOf, castAddressSigner(name), probe);
      switch (command) {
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
        case "declineRequest": {
          const from = keyOf(args.from);
          const request = (await peer.snapshot()).requests.incoming.find(
            (item) => item.person.id === from && item.status === "pending",
          );
          if (!request) return { ok: false, error: "no pending request from that peer" };
          return commandResult(await peer.respondToRequest(request.id, command === "acceptRequest" ? "accept" : "decline"), args.refused);
        }
        case "block":
        case "removeFriend":
        case "unblock": {
          const target = keyOf(args.peer);
          if (target === undefined) return { ok: false, error: "unknown peer for peer" };
          if (command === "unblock") return commandResult(await peer.unblock(target));
          return commandResult(await peer.manageFriend(target, command === "block" ? "block" : "remove"));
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
        default: return { ok: false, error: `unknown command: ${command}` };
      }
    },
    async view() {
      const { friends, blocked, requests, presence, reachability, settings, limits, findings, versionNotices, groups } = await peer.snapshot();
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
        friends: edges.sort((a, b) => a.peer.localeCompare(b.peer)),
        groups: groupScenarioView(groups, nameOf, probe?.readAvatar()),
        requests: {
          incoming: requests.incoming.map((request) => ({
            from: nameOf(request.person.id), status: scenarioStatus(request.status), expiresAt: request.expiresAt ?? null,
          })).sort((a, b) => a.from.localeCompare(b.from)),
          outgoing: requests.outgoing.map((request) => ({
            to: nameOf(request.person.id), status: scenarioStatus(request.status), expiresAt: request.expiresAt ?? null,
          })).sort((a, b) => a.to.localeCompare(b.to)),
        },
        audience: presence.audience,
        reachability,
        settings,
        limits,
        probe: probe?.read(),
        profileReply: probe?.readProfile(),
        findings: findings.map((item) => item.code),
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
