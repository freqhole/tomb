import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { avatarHash, isAvatarData } from "../../../avatar/value.js";
import { verifySignature } from "../../../identity/verify-signature.js";
import { GroupCardSchema, type GroupCard, type GroupNoticeKind } from "../../../protocol/codegen/schema.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import { checkLimit } from "../../../social/core/limits.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { InboxEntry } from "../../../inbox/read-model/contracts.js";
import { personView } from "../../projections.js";
import { groupRecords, memberships, ownedGroups, readGroupRecords } from "../../../social/group/records.js";
import { groupFailure, type GroupPort, type GroupResult, type PeerGroups } from "../../groups.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { scopeFor } from "../ids.js";
import { pendingInvites } from "../limits/count.js";
import { entry } from "../notifications/entry.js";
import { decodeWire } from "../relay/session.js";
import { sendGroup } from "./direct.js";
import { groupBytes, isGroupMessage } from "./wire.js";

type GroupState = Awaited<ReturnType<typeof groupRecords>>;

const noGroup = groupFailure("not_found", "no such group");
const noInvite = groupFailure("not_found", "no such pending group invitation");

function checkCard({ name, ...rest }: GroupCard) {
  return GroupCardSchema.safeParse({
    name: typeof name === "string" ? name.trim() : name,
    ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
  });
}

const badPicture = groupFailure("invalid_card", "the group picture is not a valid image");

export function createGroups(ctx: CoreContext): GroupPort {
  const now = () => ctx.clock.now();
  const groupLimit = ({ owned, memberOf }: GroupState) => checkLimit(ctx.limits, "groups", owned.length + memberOf.length);
  const inviteLimit = (state: GroupState) => checkLimit(ctx.limits, "pendingInvites", pendingInvites(state));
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

  const owned = async (groupId: string) => (await read()).owned.find(({ body }) => body.groupId === groupId);
  type Owned = NonNullable<Awaited<ReturnType<typeof owned>>>;
  const save = (group: Owned, card: GroupCard) =>
    write((tx) => ownedGroups.put(tx, { ...group.body, card }, now(), group.row));
  const announce = (group: Owned, card: GroupCard) =>
    notify(group.body.groupId, group.body.members, { kind: "updated", card });

  const registerOutbox = () => ctx.outbox.register("group-invite", {
    async send(item) {
      const group = await owned(item.payloadRef);
      if (!group?.body.pending.some(({ id, peer }) => id === item.id && peer === item.target)) {
        return { status: "cancelled" };
      }
      const sent = await sendGroup(ctx, item.target, {
        type: "haruspex:group-invite", v: 1, group_id: item.payloadRef, invite_id: item.id, card: group.body.card,
      });
      return sent.ok ? { status: "accepted" }
        : { status: sent.reason === "unreachable" ? "retry" : "fail", reason: sent.reason };
    },
    async cancel(tx, item) {
      const group = (await groupRecords(tx, now())).owned.find(({ body }) => body.groupId === item.payloadRef);
      if (!group) return;
      const pending = group.body.pending.filter(({ id }) => id !== item.id);
      if (pending.length !== group.body.pending.length) {
        await ownedGroups.put(tx, { ...group.body, pending }, now(), group.row);
      }
    },
  });

  const api: Required<PeerGroups> = {
    create: (name, { avatar, ...options } = {}) => command<string>(async () => {
      const card = checkCard({ ...options, name, created_at: now() });
      if (!card.success) return groupFailure("invalid_card", card.error.message);
      if (avatar !== undefined && !isAvatarData(avatar)) return badPicture;
      const limited = groupLimit(await read());
      if (limited) return limited;
      const groupId = ctx.ids.next("group");
      const put = (hash?: string) => write((tx) => ownedGroups.put(tx, {
        groupId, card: hash === undefined ? card.data : { ...card.data, avatar: hash }, members: [], pending: [],
      }, now()));
      await (avatar === undefined ? put() : ctx.avatars.writeGroup(avatar, put));
      return { ok: true, value: groupId };
    }),
    rename: (groupId, name) => command<void>(async () => {
      const group = await owned(groupId);
      if (!group) return noGroup;
      const card = checkCard({ ...group.body.card, name });
      if (!card.success) return groupFailure("invalid_card", card.error.message);
      if (card.data.name === group.body.card.name) return { ok: true };
      await save(group, card.data);
      return announce(group, card.data);
    }),
    setAvatar: (groupId, picture) => command<void>(async () => {
      const group = await owned(groupId);
      if (!group) return noGroup;
      if (picture !== null && !isAvatarData(picture)) return badPicture;
      const { avatar: previous, ...rest } = group.body.card;
      const avatar = picture === null ? undefined : avatarHash(picture);
      if (avatar === previous) return { ok: true };
      const card = avatar === undefined ? rest : { ...rest, avatar };
      if (picture === null) {
        await save(group, card);
        await ctx.avatars.cleanup();
      } else await ctx.avatars.writeGroup(picture, () => save(group, card));
      return announce(group, card);
    }),
    invite: (groupId, text) => command<string>(async () => {
      const parsed = parsePeerKey(text);
      if (!parsed.ok) return groupFailure("failed", "invalid peer key");
      const friend = parsed.peer_key;
      const state = await read();
      const group = state.owned.find(({ body }) => body.groupId === groupId);
      if (!group) return noGroup;
      const { members, pending } = group.body;
      if (members.includes(friend)) return groupFailure("already_member", "friend is already a member");
      if (pending.some(({ peer }) => peer === friend)) return groupFailure("already_invited", "friend already has an invitation");
      if (!isFriend(liveEdge(await ctx.readSender(friend), friend)?.status)) {
        return groupFailure("not_a_friend", "group messages may only be sent to an active friend");
      }
      const limited = inviteLimit(state) ?? checkLimit(ctx.limits, "groupMembers", members.length + pending.length);
      if (limited) return limited;
      const id = ctx.ids.next("group-invite");
      const sent = await ctx.outbox.enqueue({ id, kind: "group-invite", target: friend, payloadRef: groupId },
        (tx) => ownedGroups.put(tx, { ...group.body, pending: [{ id, peer: friend }, ...pending] }, now(), group.row));
      if (!sent.ok) return sent.reason === "limit_reached" ? sent : groupFailure("failed", sent.detail);
      if (sent.value.status === "delivered") return { ok: true, value: id };
      if (sent.value.status === "waiting") return { ok: true, value: id, queued: true };
      const reason = sent.value.lastError;
      return reason === "unsupported" || reason === "not_a_friend" ? groupFailure(reason, "friend cannot receive group invites")
        : groupFailure("failed", reason ?? "group invite was not delivered");
    }),
    removeMember: (groupId, text) => command<void>(async () => {
      const parsed = parsePeerKey(text);
      if (!parsed.ok) return groupFailure("failed", "invalid peer key");
      const friend = parsed.peer_key;
      const group = await owned(groupId);
      if (!group) return noGroup;
      if (!group.body.members.includes(friend)) return groupFailure("not_found", "friend is not a member");
      const members = group.body.members.filter((key) => key !== friend);
      await write((tx) => ownedGroups.put(tx, { ...group.body, members }, now(), group.row));
      return notify(groupId, [friend], { kind: "removed" });
    }),
    delete: (groupId) => command<void>(async () => {
      const group = await owned(groupId);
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
      const limited = answer === "accept" ? groupLimit(state) : undefined;
      if (limited) return limited;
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
    // what to start once the change is committed: a picture offer to a new member, a picture fetch from the owner.
    let after: (() => Promise<void>) | undefined;
    let noticeEntry: InboxEntry | undefined;
    return serial(async () => { await edit(async (tx) => {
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
          // an invitation is not a command, so past the limit it is dropped and counted, not refused.
          const limited = inviteLimit(state);
          if (limited) {
            ctx.emergent("group_limit_reached", limited.detail, from, inviteId);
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
            if (frame.answer === "accept" && group.body.card.avatar !== undefined) after = () => ctx.avatars.offer(from);
          }
          return true;
        }
        case "haruspex:group-notice": {
          const group = state.memberOf.find(({ body }) => body.owner === from && body.groupId === frame.group_id);
          if (!group) return false;
          const { notice } = frame;
          const mark = () => entry(`group:${group.row.id}:${group.row.revision + 1}`, {
            kind: "system", createdAt: at, from: personView(from, undefined),
            summary: { key: "inbox-notification-system" },
          }, "system", frame.group_id);
          if (notice.kind !== "updated") {
            await memberships.put(tx, group.body, at, group.row, true);
            noticeEntry = mark();
            return true;
          }
          // the creation time is set once by the owner: a notice that changes it is not taken at all.
          const createdAt = group.body.card.created_at;
          if (notice.card.created_at !== undefined && notice.card.created_at !== createdAt) return false;
          const card = createdAt === undefined ? notice.card : { ...notice.card, created_at: createdAt };
          if (JSON.stringify(card) !== JSON.stringify(group.body.card)) {
            noticeEntry = mark();
          }
          await memberships.put(tx, { ...group.body, card }, at, group.row);
          if (card.avatar !== undefined) after = () => ctx.avatars.groupPictures(device);
          return true;
        }
        default:
          return false;
      }
    });
    if (noticeEntry) ctx.options.onInboxEntry?.(noticeEntry);
    if (after) ctx.track(after());
    });
  }

  return { api, read, receive, registerOutbox };
}
