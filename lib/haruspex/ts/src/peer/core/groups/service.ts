import type { PeerKey } from "../../../identity/index.js";
import { verifySignature } from "../../../identity/verify-signature.js";
import { GroupCardSchema, type GroupCard, type GroupNoticeKind } from "../../../protocol/codegen/schema.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  groupRecords, MAX_GROUPS, MAX_MEMBERS, MAX_PENDING_INVITES, memberships, ownedGroups, readGroupRecords,
} from "../../../social/group/records.js";
import { groupFailure, type GroupPort, type GroupResult, type PeerGroups } from "../../groups.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { scopeFor } from "../ids.js";
import { decodeWire } from "../relay/session.js";
import { sendGroup } from "./direct.js";
import { groupBytes, isGroupMessage } from "./wire.js";

const noGroup = groupFailure("not_found", "no such group");
const noInvite = groupFailure("not_found", "no such pending group invitation");
const inviteLimit = groupFailure("limit_reached", "pending group invitation limit reached");
const groupLimit = groupFailure("limit_reached", "group limit reached");
const maxGroups = ({ owned, memberOf }: Awaited<ReturnType<typeof groupRecords>>) =>
  owned.length + memberOf.length >= MAX_GROUPS;
const maxInvites = ({ owned, invites }: Awaited<ReturnType<typeof groupRecords>>) =>
  invites.length + owned.reduce((count, { body }) => count + body.pending.length, 0) >= MAX_PENDING_INVITES;

function checkCard(name: string, { description, accent }: Omit<GroupCard, "name"> = {}) {
  return GroupCardSchema.safeParse({
    name: typeof name === "string" ? name.trim() : name,
    ...(description === undefined ? {} : { description }),
    ...(accent === undefined ? {} : { accent }),
  });
}

export function createGroups(ctx: CoreContext): GroupPort {
  const now = () => ctx.clock.now();
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work, work);
    tail = next;
    return next;
  }

  const read = () => readGroupRecords(ctx.store, now());
  async function edit(work: (tx: SocialTransaction) => Promise<boolean>) {
    const tx = await ctx.store.begin();
    let committed = false;
    try {
      if (await work(tx)) {
        await tx.commit();
        committed = true;
      }
    } finally {
      if (!committed) await tx.rollback();
    }
    if (committed) ctx.options.onChange?.();
  }
  const write = (work: (tx: SocialTransaction) => Promise<void>) =>
    edit(async (tx) => { await work(tx); return true; });

  function command<T>(work: () => Promise<GroupResult<T>>): Promise<GroupResult<T>> {
    return serial(async () => {
      try {
        const { signer, transport } = ctx.options;
        const own = await ctx.devices?.setFor(ctx.key);
        const active = own ? own.devices.some(({ key, status }) => key === signer.key && status === "active")
          : signer.key === ctx.key;
        return active && signer.key === transport.self ? await work()
          : groupFailure("not_active", "the sending device is not active");
      } catch (error) {
        return groupFailure("failed", error instanceof Error ? error.message : String(error));
      }
    });
  }

  async function notify(groupId: string, peers: readonly PeerKey[], notice: GroupNoticeKind): Promise<GroupResult> {
    let missed = 0;
    for (const peer of peers) {
      const sent = await sendGroup(ctx, peer, { type: "haruspex:group-notice", v: 1, group_id: groupId, notice });
      if (!sent.ok) missed++;
    }
    return missed === 0 ? { ok: true }
      : groupFailure("unreachable", `group changed locally; notice did not reach ${missed} member(s)`);
  }

  const api: PeerGroups = {
    create: (name, options) => command<string>(async () => {
      const card = checkCard(name, options);
      if (!card.success) return groupFailure("invalid_card", card.error.message);
      if (maxGroups(await read())) return groupLimit;
      const groupId = ctx.ids.next("group");
      await write((tx) => ownedGroups.put(tx, { groupId, card: card.data, members: [], pending: [] }, now()));
      return { ok: true, value: groupId };
    }),
    rename: (groupId, name) => command<void>(async () => {
      const group = (await read()).owned.find(({ body }) => body.groupId === groupId);
      if (!group) return noGroup;
      const card = checkCard(name, group.body.card);
      if (!card.success) return groupFailure("invalid_card", card.error.message);
      if (card.data.name === group.body.card.name) return { ok: true };
      await write((tx) => ownedGroups.put(tx, { ...group.body, card: card.data }, now(), group.row));
      return notify(groupId, group.body.members, { kind: "updated", card: card.data });
    }),
    invite: (groupId, friend) => command<string>(async () => {
      const state = await read();
      const group = state.owned.find(({ body }) => body.groupId === groupId);
      if (!group) return noGroup;
      const { members, pending, card } = group.body;
      if (members.includes(friend)) return groupFailure("already_member", "friend is already a member");
      if (pending.some(({ peer }) => peer === friend)) return groupFailure("already_invited", "friend already has an invitation");
      if (maxInvites(state)) return inviteLimit;
      if (members.length + pending.length >= MAX_MEMBERS) return groupFailure("limit_reached", "group member limit reached");
      const id = ctx.ids.next("group-invite");
      const sent = await sendGroup(ctx, friend, { type: "haruspex:group-invite", v: 1, group_id: groupId, invite_id: id, card });
      if (!sent.ok) return sent;
      await write((tx) => ownedGroups.put(tx, { ...group.body, pending: [{ id, peer: friend }, ...pending] }, now(), group.row));
      return { ok: true, value: id };
    }),
    removeMember: (groupId, friend) => command<void>(async () => {
      const group = (await read()).owned.find(({ body }) => body.groupId === groupId);
      if (!group) return noGroup;
      if (!group.body.members.includes(friend)) return groupFailure("not_found", "friend is not a member");
      const members = group.body.members.filter((key) => key !== friend);
      await write((tx) => ownedGroups.put(tx, { ...group.body, members }, now(), group.row));
      return notify(groupId, [friend], { kind: "removed" });
    }),
    delete: (groupId) => command<void>(async () => {
      const group = (await read()).owned.find(({ body }) => body.groupId === groupId);
      if (!group) return noGroup;
      await write((tx) => ownedGroups.put(tx, group.body, now(), group.row, true));
      return notify(groupId, group.body.members, { kind: "deleted" });
    }),
    respondToInvite: (inviteId, answer) => command<void>(async () => {
      if (answer !== "accept" && answer !== "decline") {
        return groupFailure("invalid_answer", "expected accept or decline");
      }
      const state = await read();
      const found = state.invites.filter(({ body }) => body.inviteId === inviteId);
      if (found.length !== 1) return noInvite;
      const [{ row, body }] = found;
      if (answer === "accept" && maxGroups(state)) return groupLimit;
      const sent = await sendGroup(ctx, body.owner, { type: "haruspex:group-reply", v: 1,
        group_id: body.groupId, invite_id: inviteId, answer });
      if (!sent.ok) return sent;
      await write((tx) => memberships.put(tx, { ...body, status: answer === "accept" ? "member" : "pending" },
        now(), row, answer === "decline"));
      return { ok: true };
    }),
    leave: (groupId) => command<void>(async () => {
      const found = (await read()).memberOf.filter(({ body }) => body.groupId === groupId);
      if (found.length !== 1) return noGroup;
      const [{ row, body }] = found;
      const sent = await sendGroup(ctx, body.owner, { type: "haruspex:group-reply", v: 1, group_id: groupId, answer: "leave" });
      if (!sent.ok) return sent;
      await write((tx) => memberships.put(tx, body, now(), row, true));
      return { ok: true };
    }),
  };

  function receive(from: PeerKey, device: PeerKey, raw: Uint8Array): Promise<void> {
    return serial(() => edit(async (tx) => {
      const scope = scopeFor(ctx.key, [from], ["friend_edge"]);
      const status = liveEdge(await tx.load(scope), from)?.status;
      if (!isFriend(status)) return false;
      const message = decodeWire(raw);
      if (!isGroupMessage(message)) return false;
      const { signature, ...frame } = message;
      const verify = ctx.options.devices?.verify ?? verifySignature;
      if (!await verify(device, groupBytes(device, ctx.key, frame), signature)) return false;
      const at = now();
      const state = await groupRecords(tx, at);
      switch (frame.type) {
        case "haruspex:group-invite": {
          const { group_id: groupId, invite_id: inviteId, card, expires_at: expiresAt } = frame;
          if (expiresAt !== undefined && expiresAt <= at) return false;
          if (state.allMemberships.some(({ body }) => body.owner === from && body.inviteId === inviteId) ||
              [...state.invites, ...state.memberOf].some(({ body }) => body.owner === from && body.groupId === groupId)) return false;
          if (maxInvites(state)) {
            ctx.emergent("group_limit_reached", inviteLimit.detail, from, inviteId);
            return false;
          }
          await memberships.put(tx, { owner: from, inviteId, groupId, card, status: "pending",
            ...(expiresAt === undefined ? {} : { expiresAt }) }, at);
          return true;
        }
        case "haruspex:group-reply": {
          const group = state.owned.find(({ body }) => body.groupId === frame.group_id);
          if (!group) return false;
          const { members, pending } = group.body;
          if (frame.answer === "leave") {
            if (!members.includes(from)) return false;
            await ownedGroups.put(tx, { ...group.body, members: members.filter((key) => key !== from) }, at, group.row);
          } else {
            const invitation = pending.find(({ id, peer }) => id === frame.invite_id && peer === from);
            if (!invitation) return false;
            await ownedGroups.put(tx, {
              ...group.body, pending: pending.filter(({ id }) => id !== invitation.id),
              members: frame.answer === "accept" ? [from, ...members] : members,
            }, at, group.row);
          }
          return true;
        }
        case "haruspex:group-notice": {
          const group = state.memberOf.find(({ body }) => body.owner === from && body.groupId === frame.group_id);
          if (!group) return false;
          const { notice } = frame;
          const body = notice.kind === "updated" ? { ...group.body, card: notice.card } : group.body;
          await memberships.put(tx, body, at, group.row, notice.kind !== "updated");
          return true;
        }
        default:
          return false;
      }
    }));
  }

  return { api, read, receive };
}
