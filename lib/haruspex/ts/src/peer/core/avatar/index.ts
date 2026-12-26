/** avatar exchange over admitted streams: profile pictures, and group pictures from a group's owner to its
 * current members. uses the peer and picture store ports, not app or transport adapters. */
import { agreesOnAvatar, type AvatarHello } from "../../../avatar/messages.js";
import type { AvatarStore } from "../../../avatar/ports.js";
import { avatarHash, isAvatarData, isAvatarHash, validAvatarData } from "../../../avatar/value.js";
import type { PeerKey } from "../../../identity/index.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { readGroupRecords } from "../../../social/group/records.js";
import { evaluateProfileDisclosure } from "../../../social/profile/profile.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext } from "../context.js";
import { dialDevice, targets } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { scopeFor } from "../ids.js";
import { observeProfileRevision, pruneProfileRevisions } from "../profile/index.js";
import { decodeWire, encodeWire, hello } from "../relay/session.js";
import type { AvatarExchange } from "./port.js";

const reference = (value: unknown) => isAvatarHash(value) ? value.toLowerCase() : undefined;
const friends = ({ edges }: SocialSnapshot) =>
  edges.filter((edge) => edge.deleted_at == null && edge.peer_key !== null && isFriend(edge.status));

export function createAvatarExchange(ctx: CoreContext, store: AvatarStore): AvatarExchange {
  const exchanges = new Map<PeerKey, Promise<void>>();
  const streams = new Set<Stream>();
  const rejected = new Map<PeerKey, Set<string>>();
  const lastPicture = new Map<PeerKey, string>();
  let closed = false;
  let tail = Promise.resolve();

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  }

  const own = async () => reference((await ctx.syncStore.fieldRecord("own_profile"))?.record.avatar);
  const enabled = () => !closed && ctx.reachability !== "nobody";

  async function access(device: PeerKey) {
    if (!enabled()) return;
    const resolved = await ctx.devices?.resolve(device);
    if (resolved?.kind === "removed" || resolved?.kind === "suspended") return;
    if (ctx.devices && !(await ctx.devices.active(ctx.key)).includes(ctx.options.transport.self)) return;
    const sibling = resolved?.kind === "own_sibling";
    const peer = sibling ? ctx.key : resolved?.kind === "friend" ? resolved.identity : device;
    const snapshot = await ctx.read([peer]);
    const edge = liveEdge(snapshot, peer);
    if (edge?.status === "blocked") return;
    const friend = isFriend(edge?.status);
    if (!sibling && !friend && ctx.reachability !== "open") return;
    const disclosure = evaluateProfileDisclosure(snapshot.policy.profile,
      { audiences: [friend || sibling ? "friend" : "stranger"], groups: [] },
      snapshot.policy.appBounds.allowedProfileFields);
    // a sibling is a friend for disclosure, but always has access to its own identity's picture.
    return { peer, sibling, edge: friend ? edge : undefined,
      allowed: sibling || (disclosure.ok && disclosure.value.fields.includes("avatar")) };
  }

  function invalid(device: PeerKey, hash?: string) {
    if (hash !== undefined) {
      const hashes = rejected.get(device) ?? new Set<string>();
      hashes.add(hash);
      rejected.set(device, hashes);
    }
    ctx.emergent("avatar_invalid", "an invalid avatar advertisement or reply was dropped", device);
  }

  // group pictures: an owner keeps and serves its groups' pictures, a member keeps the ones it fetched.
  const groupRecords = () => readGroupRecords(ctx.store, ctx.clock.now());
  const pictures = (groups: readonly { body: { card: { avatar?: string } } }[]) =>
    groups.flatMap(({ body }) => reference(body.card.avatar) ?? []);
  const groupHashes = async () => {
    const { owned, memberOf } = await groupRecords();
    return pictures([...owned, ...memberOf]);
  };
  const ownerOf = async (owner: PeerKey) =>
    pictures((await groupRecords()).memberOf.filter(({ body }) => body.owner === owner));
  async function servesGroup(device: PeerKey, hash: string) {
    const sender = await access(device);
    return sender !== undefined && !sender.sibling && (await groupRecords()).owned.some(({ body }) =>
      reference(body.card.avatar) === hash && body.members.includes(sender.peer));
  }

  async function references(snapshot: SocialSnapshot) {
    const refs = new Map(friends(snapshot).map((edge) => [edge.peer_key!, reference(edge.card?.avatar)]));
    refs.set(ctx.key, await own());
    return refs;
  }

  async function sweep(snapshot: SocialSnapshot) {
    const refs = await references(snapshot);
    const held = new Set(await store.keys());
    for (const [peer, hash] of lastPicture) {
      if (refs.get(peer) === undefined || !held.has(hash)) lastPicture.delete(peer);
    }
    for (const [peer, hash] of refs) {
      if (hash !== undefined && held.has(hash)) lastPicture.set(peer, hash);
    }
    const retained = new Set([...refs.values(), ...lastPicture.values(), ...await groupHashes()]);
    for (const hash of held) {
      if (!retained.has(hash)) await store.delete(hash);
    }
  }

  async function learn(device: PeerKey, message: AvatarHello) {
    if (!agreesOnAvatar(message.capabilities.features)) return;
    const hash = reference(message.avatarBlobId);
    if (hash === undefined && message.avatarBlobId !== undefined) {
      invalid(device);
      return;
    }
    return serialize(async () => {
      const sender = await access(device);
      if (!sender || !enabled()) return;
      // hello cannot change own_profile; device sync is the authority for that record.
      if (sender.sibling) return hash === await own() ? hash : undefined;
      // a missing advertisement can mean this device has not fetched the current picture yet.
      // revision-aware peers clear it explicitly in their disclosed profile instead.
      if (hash === undefined && message.capabilities.profileRevision !== undefined) return;
      if (!sender.edge || (hash ?? null) === (sender.edge.card?.avatar ?? null)) return sender.edge ? hash : undefined;
      const saved = await ctx.friends.storeContactCard({
        peer: sender.peer, authenticated: true, avatar: hash ?? null, name: sender.peer,
      }, scopeFor(ctx.key, [sender.peer]), ctx.clock.now());
      if (!saved.ok) {
        ctx.emergent("profile_response_failed", ctx.describe(saved.error), sender.peer);
        return;
      }
      await sweep(await ctx.read());
      return hash;
    });
  }

  const missing = async (device: PeerKey, hash: string | undefined): Promise<boolean> =>
    hash !== undefined && !rejected.get(device)?.has(hash) && await store.get(hash) === undefined;

  /** greets one device, asks for the hash `choose` picks from its hello-ok, and keeps the bytes while `still` holds. */
  async function fetch(peer: PeerKey, device: PeerKey, choose: (answer: AvatarHello) => Promise<string | undefined>,
    still: (hash: string) => Promise<boolean>, profileOnly = false) {
    const stream = await dialDevice(ctx, peer, device);
    if (!stream) return;
    streams.add(stream);
    const cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + 10_000), () => stream.close());
    try {
      const frames = stream.frames()[Symbol.asyncIterator]();
      const greeting = await hello(ctx, "hello", device, { profileOnly });
      if (!enabled()) return;
      await stream.send(encodeWire(greeting));
      const answer = await frames.next();
      if (answer.done || !enabled() || !ctx.inboundBudget.allow(device)) return;
      const message = decodeWire(answer.value);
      if (message?.type !== "hello-ok") return;
      if (peer !== ctx.key) ctx.versions.observe(peer, message.capabilities);
      ctx.track(observeProfileRevision(ctx, device, message.capabilities.profileRevision));
      if (!agreesOnAvatar(message.capabilities.features)) return;
      const hash = await choose(message);
      if (hash === undefined || !await missing(device, hash) || !enabled()) return;
      await stream.send(encodeWire({ type: "haruspex:avatar-request", v: 1, hash }));
      const reply = await frames.next();
      if (reply.done || !enabled() || !ctx.inboundBudget.allow(device)) return;
      let received;
      try { received = decodeWire(reply.value); }
      catch { invalid(device, hash); return; }
      if (received?.type !== "haruspex:avatar" || reference(received.hash) !== hash ||
          (received.data !== null && !validAvatarData(hash, received.data))) {
        invalid(device, hash);
        return;
      }
      if (received.data === null) return;
      const data = received.data;
      await serialize(async () => {
        if (!enabled() || !await still(hash)) return;
        await store.put(hash, data);
        await sweep(await ctx.read());
        ctx.options.onChange?.();
      });
    } finally {
      cancel();
      stream.close();
      streams.delete(stream);
    }
  }

  async function connect(device: PeerKey, mode: "arrival" | "friend-arrival" | "learned" | "sync" | "announce", learned?: string) {
    if (!enabled() || exchanges.has(device)) return;
    const exchange = (async () => {
      const sender = await access(device);
      if (!sender || (!sender.sibling && !sender.edge) || !enabled()) return;
      if (mode === "friend-arrival" && !sender.edge) return;
      const wanted = sender.sibling ? await own() : reference(sender.edge?.card?.avatar);
      if (mode === "learned" && (wanted !== learned || !await missing(device, learned))) return;
      if (mode === "sync" && (!sender.sibling || !await missing(device, wanted))) return;
      if (mode === "arrival" && !(sender.allowed && await own()) && !await missing(device, wanted)) return;
      await fetch(sender.peer, device,
        async (message) => await learn(device, message) ?? (mode === "sync" && wanted === learned ? wanted : undefined),
        async (hash) => {
          const current = await access(device);
          return current !== undefined && (current.sibling ? await own() : reference(current.edge?.card?.avatar)) === hash;
        }, mode === "friend-arrival");
    })().finally(() => { exchanges.delete(device); });
    exchanges.set(device, exchange);
    await exchange;
  }

  /** greets each of a friend's devices so it can learn what it misses from us. */
  async function offer(peer: PeerKey) {
    for (const device of await targets(ctx, peer)) ctx.track(connect(device, "announce"));
  }

  /** a member asks a group owner's device for the group pictures it does not hold yet. */
  async function groupPictures(device: PeerKey) {
    const sender = await access(device);
    if (!sender?.edge || !enabled()) return;
    for (const hash of new Set(await ownerOf(sender.peer))) {
      if (await missing(device, hash)) {
        await fetch(sender.peer, device, async () => hash, async () => (await ownerOf(sender.peer)).includes(hash));
      }
    }
  }

  return {
    async advertisement(device) {
      const hash = await own();
      if (hash === undefined) return;
      const recipient = await access(device);
      if (recipient?.allowed && (recipient.sibling || recipient.edge) && await store.get(hash) !== undefined &&
          enabled() && hash === await own()) return { avatarBlobId: hash };
    },
    async observe(device, message) {
      const hash = await learn(device, message);
      if (hash !== undefined) await connect(device, "learned", hash);
      await groupPictures(device);
    },
    async reply(device, { hash }) {
      const ref = hash.toLowerCase();
      // the owner's own picture goes to whom the profile allows; a group's picture only to its current members.
      const allowed = async () => enabled() &&
        ((ref === await own() && (await access(device))?.allowed === true) || await servesGroup(device, ref));
      const data = await allowed() ? await store.get(ref) : undefined;
      return { type: "haruspex:avatar", v: 1, hash, data: data !== undefined && await allowed() ? data : null };
    },
    arrived: (device, greet) => connect(device, greet ? "friend-arrival" : "arrival"),
    async received(device, hash) {
      // a greeting already in flight may have seen an older hash than the profile reply did.
      await exchanges.get(device)?.catch(() => undefined);
      await connect(device, "learned", reference(hash));
    },
    synced: (device, receivedHash) => connect(device, "sync", reference(receivedHash)),
    groupPictures,
    offer,
    cleanup: () => serialize(async () => {
      const snapshot = await ctx.read();
      pruneProfileRevisions(ctx, snapshot);
      await sweep(snapshot);
    }),
    async read(snapshot) {
      return new Map(await Promise.all([...(await references(snapshot))].flatMap(([peer, hash]) => hash === undefined ? [] : [
        (async () => {
          const fallback = lastPicture.get(peer);
          const avatar = await store.get(hash) ?? (fallback !== undefined ? await store.get(fallback) : undefined);
          return [peer, avatar === undefined ? { avatarPending: true as const } : { avatar }] as const;
        })(),
      ])));
    },
    async readGroups() {
      return new Map(await Promise.all((await groupHashes()).map(async (hash) => {
        const avatar = await store.get(hash);
        return [hash, avatar === undefined ? { avatarPending: true as const } : { avatar }] as const;
      })));
    },
    /** validate and store picture bytes before publishing the hash; cleanup sweeps a failed write's orphan. */
    async writeOwn(data, fields) {
      if (!isAvatarData(data)) throw new Error("invalid avatar data");
      const hash = avatarHash(data);
      await serialize(async () => {
        await store.put(hash, data);
        await ctx.writeSyncFields("own_profile", { ...fields, avatar: hash });
        const snapshot = await ctx.read();
        await sweep(snapshot);
        for (const edge of friends(snapshot)) await offer(edge.peer_key!);
      });
    },
    async writeGroup(data, commit) {
      if (!isAvatarData(data)) throw new Error("invalid avatar data");
      const hash = avatarHash(data);
      await serialize(async () => {
        await store.put(hash, data);
        await commit(hash);
        await sweep(await ctx.read());
      });
    },
    undo: (id) => serialize(() => ctx.syncStore.undo(id, async (hash) =>
      hash === null || (isAvatarHash(hash) && await store.get(hash) !== undefined))),
    close() {
      closed = true;
      for (const stream of streams) stream.close();
    },
  };
}
