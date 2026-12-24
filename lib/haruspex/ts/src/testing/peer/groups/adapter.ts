import type { PeerKey } from "../../../identity/index.js";
import type { Signer } from "../../../identity/signing.js";
import type { Peer } from "../../../peer/api.js";
import { signGroup, type GroupBody } from "../../../peer/core/groups/wire.js";
import type { GroupResult, PeerGroupsSnapshot } from "../../../peer/groups.js";
import type { createProbe } from "../probe.js";

const commands = [
  "createGroup", "renameGroup", "inviteToGroup", "removeGroupMember", "deleteGroup",
  "answerGroupInvite", "leaveGroup", "probeGroup",
] as const;
type GroupScenarioCommand = typeof commands[number];

export function isGroupCommand(command: string): command is GroupScenarioCommand {
  return commands.some((name) => name === command);
}

const error = (detail: string) => ({ ok: false as const, error: detail });
const ok = { ok: true as const };

export async function runGroupScenario(
  command: GroupScenarioCommand, args: Readonly<Record<string, unknown>>,
  peer: Peer, keyOf: (value: unknown) => PeerKey | undefined, signer: Signer, probe?: ReturnType<typeof createProbe>,
) {
  const name = args.name;
  const groups = (await peer.snapshot()).groups;
  const owned = groups.owned.find((group) => group.name === name);
  const member = groups.memberOf.find((group) => group.name === name);
  const invite = groups.invites.find(({ group }) => group.name === name);
  const to = keyOf(args.to ?? args.peer);
  const check = (result: GroupResult<string> | GroupResult) => args.reason === undefined
    ? result.ok ? ok : error(`${result.reason}: ${result.detail}`)
    : !result.ok && result.reason === args.reason ? ok : error(`expected ${args.reason}, got ${JSON.stringify(result)}`);

  switch (command) {
    case "createGroup": {
      if (typeof name !== "string") return error("expected a group name");
      const options = {
        description: typeof args.description === "string" ? args.description : undefined,
        accent: typeof args.accent === "number" ? args.accent : undefined,
      };
      return check(await peer.groups.create(name, options));
    }
    case "renameGroup":
      return owned && typeof args.newName === "string" ? check(await peer.groups.rename(owned.id, args.newName))
        : error("expected an owned group and a new name");
    case "inviteToGroup":
      return owned && to ? check(await peer.groups.invite(owned.id, to)) : error("expected an owned group and a peer");
    case "removeGroupMember":
      return owned && to ? check(await peer.groups.removeMember(owned.id, to)) : error("expected an owned group and a peer");
    case "deleteGroup":
      return owned ? check(await peer.groups.delete(owned.id)) : error("expected an owned group");
    case "answerGroupInvite":
      return invite && (args.answer === "accept" || args.answer === "decline")
        ? check(await peer.groups.respondToInvite(invite.id, args.answer)) : error("expected an invitation and answer");
    case "leaveGroup":
      return member ? check(await peer.groups.leave(member.id)) : error("expected a membership");
    case "probeGroup": {
      if (!probe || !to) return error("group probe requires a known target");
      const message = args.message;
      const start = args.start ?? 0;
      const count = args.count ?? 1;
      const copies = args.copies ?? 1;
      if (typeof start !== "number" || typeof count !== "number" || typeof copies !== "number" ||
          ![start, count, copies].every(Number.isSafeInteger) || start < 0 || count < 1 || copies < 1 ||
          count * copies > 100) return error("expected a bounded group probe batch");
      const packets = [];
      for (let index = start; index < start + count; index++) {
        let body: GroupBody;
        if (message === "invite") {
          body = { type: "haruspex:group-invite", v: 1, invite_id: `probe-invite-${index}`,
            group_id: `probe-group-${index}`, card: { name: `probe group ${index}` } };
        } else if ((message === "accept" || message === "decline" || message === "leave") && invite) {
          body = { type: "haruspex:group-reply", v: 1, group_id: invite.group.id, answer: message,
            ...(message === "leave" ? {} : { invite_id: "wrong-invite-id" }) };
        } else if (message === "deleted" && member) {
          body = { type: "haruspex:group-notice", v: 1, group_id: member.id, notice: { kind: "deleted" } };
        } else return error("unknown group probe or no matching group");
        const packet = await signGroup(signer, keyOf(args.signedFor) ?? to, body);
        for (let copy = 0; copy < copies; copy++) packets.push(packet);
      }
      return probe.groups(to, peer.key, packets);
    }
  }
}

export function groupScenarioView(groups: PeerGroupsSnapshot, nameOf: (key: string) => string) {
  const card = ({ name, description, accent, owner }: PeerGroupsSnapshot["memberOf"][number]) =>
    ({ name, description, accent, owner: nameOf(owner.id) });
  const roster = ({ person }: { person: { id: string } }) => ({ peer: nameOf(person.id) });
  return {
    owned: groups.owned.map((group) => ({
      ...card(group), members: group.members.map(roster), pendingInvites: group.pendingInvites.map(roster),
    })),
    memberOf: groups.memberOf.map(card),
    invites: groups.invites.map(({ group }) => card(group)),
  };
}
