import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createGenesis } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { PeerKey } from "../../identity/index.js";
import type { P2PIdentity } from "../../identity/types.js";
import { receiveDelivery } from "../../inbox/model.js";
import { createSocialInboxStore } from "../../inbox/social-store.js";
import { RecordIdSchema, UnixMillisSchema } from "../../social/core/primitives.js";
import { memberships, ownedGroups } from "../../social/group/records.js";
import { ProfileRules } from "../../social/profile/profile.js";
import { REACHABILITY } from "../../social/profile/reachability.js";
import type { PresenceAudience } from "../../social/profile/presence.js";
import { GroupCardSchema } from "../../protocol/codegen/schema.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import type { SocialStore } from "../../social/core/contracts.js";
import { nodeIdFromPeerKey } from "../../transport/node-key.js";
import type { Transport } from "../../transport/ports.js";
import { assemblePeer, type PeerOptions } from "../../peer/assemble.js";
import { CoreContext } from "../../peer/core/context.js";
import { writeChatHistory } from "../../peer/core/chat/records.js";
import { id as chatId, pairThread } from "../../peer/core/chat/content.js";
import { peerCoreSnapshot } from "../../peer/core/ids.js";
import { saveSettings } from "../../peer/core/presence/settings.js";
import { createTrace } from "../../peer/core/trace.js";
import { SeedBootstrapError, type BootstrapMaterial, type BootstrapPorts, type Seed } from "../../peer/bootstrap/bootstrap.js";
import type { LocalPeer } from "../../peer/api.js";
import { personasSchema } from "./persona.js";
import { seedSocial } from "./social.js";
import { world as castWorld } from "./world.generated.js";

const name = z.string().regex(/^[a-z][a-z0-9-]*$/);
const pair = { from: name, to: name };
const baseWorldSchema = z.strictObject({
  version: z.literal(7),
  people: z.record(name, z.strictObject({
    name: z.string(), bio: z.string(), accent: z.int(), seed: name,
    status: z.strictObject({ text: z.string(), emoji: z.string().optional() }).optional(),
  })),
  friends: z.array(z.strictObject({ ...pair, tags: z.array(z.string()) })),
  requests: z.array(z.strictObject(pair)),
  ignored: z.array(z.strictObject({ owner: name, requester: name })),
  groups: z.array(z.strictObject({
    name: z.string(),
    description: z.string(),
    accent: z.int(),
    owner: name,
    members: z.array(name),
    pendingInvitees: z.array(name),
    createdAt: UnixMillisSchema,
  })),
  // local history as each member's device would hold it; `readUpTo` counts the messages each has read.
  chats: z.array(z.strictObject({
    id: name,
    members: z.array(name).min(2),
    messages: z.array(z.strictObject({ from: name, text: z.string().min(1), at: UnixMillisSchema })).min(1),
    readUpTo: z.record(name, z.int().nonnegative()),
  })),
  shares: z.array(z.strictObject({
    ...pair, id: name, app: name, title: z.string().min(1),
    payloadRef: z.strictObject({ target: z.enum(["app", "web"]), url: z.string().min(1) }),
  })),
  settings: z.record(name, z.strictObject({
    reachability: z.enum(REACHABILITY),
    presenceAudience: z.enum(["friends", "everyone", "nobody"] satisfies readonly PresenceAudience[]),
  })),
  personas: personasSchema,
});
const namedSeedSchema = baseWorldSchema.omit({ version: true }).extend({
  blocks: z.array(z.strictObject({ owner: name, peer: name })),
  offline: z.array(name),
  apps: z.record(name, z.array(z.string().min(1))),
  statuses: z.record(name, z.strictObject({
    text: z.string(), emoji: z.string().optional(), clearAt: UnixMillisSchema.optional(),
  })),
  now: UnixMillisSchema,
});
const worldSchema = baseWorldSchema.extend({ seeds: z.record(name, namedSeedSchema).optional() }).superRefine((world, context) => {
  const people = Object.keys(world.people).sort();
  const personas = Object.keys(world.personas).sort();
  if (people.length !== personas.length || people.some((person, index) => person !== personas[index])) {
    context.addIssue({ code: "custom", path: ["personas"], message: "personas must match the people" });
  }
  for (const [seedName, seed] of Object.entries(world.seeds ?? {})) {
    const additional = Object.keys(seed.people).sort();
    const policies = Object.keys(seed.personas).sort();
    if (additional.length !== policies.length || additional.some((person, index) =>
      person !== policies[index] || Object.hasOwn(world.people, person))) {
      context.addIssue({ code: "custom", path: ["seeds", seedName], message: "seed people and personas must match and be new" });
    }
  }
});

// group ids are `group-` plus the lowercase name with spaces replaced by hyphens.
const groupId = (name: string) => `group-${name.toLowerCase().replaceAll(" ", "-")}`;
const groupInviteId = (id: string, invitee: string) => `invite-${id}-${invitee}`;
// a pair's history lives in its derived thread; each cast message id is derived from its place.
const seedThread = (id: string, members: readonly PeerKey[]) => members.length === 2 ? pairThread(members[0]!, members[1]!) : id;
const seedMessage = (id: string, index: number, author: PeerKey) =>
  chatId(author, bytesToHex(blake3(new TextEncoder().encode(`${id}-${index + 1}`))).slice(0, 32));

async function seedGroups(
  store: SocialStore,
  groups: z.output<typeof worldSchema>["groups"],
  people: Map<string, { profile: { name: string; bio: string; accent: number }; signer: ReturnType<typeof ed25519Signer> }>,
  friends: readonly { from: string; to: string }[],
  localName: string,
) {
  const isFriend = (owner: string, other: string) => friends.some(({ from, to }) =>
    (from === owner && to === other) || (from === other && to === owner));
  const ids = new Set<string>();
  for (const group of groups) {
    const id = groupId(group.name);
    if (ids.has(id)) throw new Error(`duplicate seed group id: ${id}`);
    ids.add(id);
    if (!people.has(group.owner) || !GroupCardSchema.safeParse({
      name: group.name, description: group.description, accent: group.accent,
    }).success) {
      throw new Error(`invalid seed group: ${group.name}`);
    }
    const roster = new Set<string>();
    for (const name of [...group.members, ...group.pendingInvitees]) {
      if (!people.has(name) || name === group.owner || roster.has(name)) {
        throw new Error(`invalid seed group roster: ${group.name}`);
      }
      roster.add(name);
      if (!isFriend(group.owner, name)) {
        throw new Error(`seed group member is not a friend of its owner: ${group.owner} and ${name}`);
      }
    }
  }

  const tx = await store.begin();
  let committed = false;
  try {
    for (const group of groups) {
      if (group.owner !== localName &&
          !group.members.includes(localName) &&
          !group.pendingInvitees.includes(localName)) continue;
      const id = groupId(group.name);
      const at = UnixMillisSchema.parse(group.createdAt);
      const card = GroupCardSchema.parse({
        name: group.name, description: group.description, accent: group.accent, created_at: at,
      });
      const owner = people.get(group.owner)!;
      if (group.owner === localName) {
        await ownedGroups.put(tx, {
          groupId: id,
          card,
          members: group.members.map(member => people.get(member)!.signer.key),
          pending: group.pendingInvitees.map(peer => ({
            id: groupInviteId(id, peer),
            peer: people.get(peer)!.signer.key,
          })),
        }, at);
      }
      if (group.members.includes(localName) || group.pendingInvitees.includes(localName)) {
        const inviteId = groupInviteId(id, localName);
        await memberships.put(tx, {
          groupId: id,
          inviteId,
          owner: owner.signer.key,
          card,
          status: group.members.includes(localName) ? "member" : "pending",
        }, at);
      }
    }
    await tx.commit();
    committed = true;
  } finally {
    if (!committed) await tx.rollback();
  }
}

/**
 * v1 demo secret: SHA-256 of UTF-8 "haruspex-cast:" followed by the seed label, with no
 * terminator. use the 32 digest bytes as the Ed25519 seed and the transport secret.
 * these keys are public and must never be used for persistent identities.
 */
const castSecret = (label: string) => sha256(`haruspex-cast:${label}`);

function createSeed(input: unknown, name: string, seedName?: string): Seed {
  const parsed = worldSchema.parse(input);
  const selected = seedName === undefined ? undefined : parsed.seeds?.[seedName];
  if (seedName !== undefined && !selected) {
    throw new SeedBootstrapError("unknown_seed", `unknown world seed: ${seedName}`);
  }
  const world = selected ? {
    ...selected,
    people: { ...parsed.people, ...selected.people },
    personas: { ...parsed.personas, ...selected.personas },
  } : parsed;
  const names = Object.keys(world.people);
  if (!Object.hasOwn(world.people, name)) {
    throw new SeedBootstrapError("unknown_cast_name", `unknown cast name ${JSON.stringify(name)}; available: ${names.join(", ")}`);
  }
  const rules = new ProfileRules();
  const people = new Map(names.map(key => {
    const person = world.people[key];
    const display = rules.validateDisplayName(person.name);
    const bio = rules.validateBio(person.bio);
    const rawStatus = selected ? selected.statuses[key] : person.status;
    const status = rawStatus === undefined ? undefined : rules.validateStatus(rawStatus);
    if (!display.ok || !display.value || !bio.ok || (status !== undefined && !status.ok)) {
      throw new Error(`invalid seed profile: ${key}`);
    }
    if (!Object.hasOwn(world.settings, key)) throw new Error(`missing seed settings: ${key}`);
    return [key, {
      profile: { name: display.value, bio: bio.value, accent: person.accent },
      status: status?.ok ? status.value : undefined,
      seed: person.seed, signer: ed25519Signer(castSecret(person.seed)),
    }];
  }));
  if (new Set([...people.values()].map(({ signer }) => signer.key)).size !== people.size) {
    throw new Error("duplicate demo seed labels");
  }
  if (selected) {
    for (const person of [...selected.offline, ...Object.keys(selected.apps), ...Object.keys(selected.statuses)]) {
      if (!people.has(person)) throw new Error(`unknown seed person: ${person}`);
    }
    const blocks = new Set<string>();
    for (const { owner, peer } of selected.blocks) {
      const pair = `${owner}:${peer}`;
      if (!people.has(owner) || !people.has(peer) || owner === peer || blocks.has(pair)) {
        throw new Error(`invalid seed block: ${owner} and ${peer}`);
      }
      blocks.add(pair);
    }
  }
  const relationships = [...world.friends, ...world.requests.map(request => ({ ...request, tags: undefined }))];
  const links = new Set<string>();
  for (const { from, to } of relationships) {
    const pair = [from, to].sort().join(":");
    if (from === to || !people.has(from) || !people.has(to) || links.has(pair)) {
      throw new Error(`invalid seed relationship: ${from} to ${to}`);
    }
    links.add(pair);
  }
  const ignored = new Set<string>();
  for (const { owner, requester } of world.ignored) {
    const pair = `${owner}:${requester}`;
    if (owner === requester || !people.has(owner) || !people.has(requester) || ignored.has(pair)) {
      throw new Error(`invalid seed ignored identity: ${requester} by ${owner}`);
    }
    ignored.add(pair);
  }
  for (const chat of world.chats) {
    const members = new Set(chat.members);
    if (members.size !== chat.members.length || !chat.members.every(member => people.has(member)) ||
        !chat.messages.every(({ from }) => members.has(from)) ||
        !Object.entries(chat.readUpTo).every(([member, count]) => members.has(member) && count <= chat.messages.length)) {
      throw new Error(`invalid seed chat: ${chat.id}`);
    }
  }
  const shareIds = new Set<string>();
  for (const { id, from, to } of world.shares) {
    const friends = world.friends.some(link => (link.from === from && link.to === to) || (link.from === to && link.to === from));
    if (!friends || shareIds.has(id)) throw new Error(`invalid seed share: ${id}`);
    shareIds.add(id);
  }

  const { signer, seed, status, profile: { name: displayName, bio, accent } } = people.get(name)!;
  const settings = world.settings[name];
  const populated = new WeakSet<SocialStore>();
  return {
    secret: () => castSecret(seed),
    profile: () => ({ name: displayName, bio, settings }),
    async populate({ social, options: getOptions }, material, clock) {
      if (material.identity !== signer.key) throw new Error("seed material does not match the cast member");
      // cast members booting on the same UTC day agree on the pending request's signed deadline.
      const day = 86_400_000;
      const now = UnixMillisSchema.parse(Math.floor(clock.now() / day) * day);
      const snapshot = peerCoreSnapshot(signer.key);
      const replay = seedSocial(social, signer, now, snapshot.policy.relay.ttlDays);
      const peers = new Map<PeerKey, string>();
      const first = !populated.has(social);
      for (const link of relationships) {
        const outgoing = link.from === name;
        if (!outgoing && link.to !== name) continue;
        const from = people.get(link.from)!;
        const to = people.get(link.to)!;
        const remote = outgoing ? to : from;
        if (first) await replay(`seed:${link.from}:${link.to}`, remote.signer, from.profile, to.profile, outgoing, link.tags);
        peers.set(remote.signer.key, remote.profile.name);
      }
      if (first) {
        await seedGroups(social, world.groups, people, world.friends, name);
        for (const chat of world.chats.filter(({ members }) => members.includes(name))) {
          const members = chat.members.map(member => people.get(member)!.signer.key);
          await writeChatHistory(social, {
            thread: { threadId: seedThread(chat.id, members), members, createdAt: chat.messages[0].at },
            messages: chat.messages.map(({ from, text, at }, index) => ({
              id: seedMessage(chat.id, index, people.get(from)!.signer.key), author: people.get(from)!.signer.key, sentAt: at, text,
              ...(from === name && { status: "delivered" as const }),
            })),
          });
        }
        const inbox = createSocialInboxStore(social);
        for (const { id, app, from, to, title, payloadRef } of world.shares ?? []) {
          if (to !== name) continue;
          const result = await receiveDelivery({
            sourceItemId: RecordIdSchema.parse(id), kind: "share", app, from: people.get(from)!.signer.key,
            to: [signer.key], summary: { title }, open: [payloadRef], actions: ["open", "dismiss"],
            expiresAt: UnixMillisSchema.parse(now + 30 * day), ext: {}, extra: {},
          }, now, inbox, { list: async () => ({ ok: true, value: [signer.key] }) });
          if (!result.ok) throw new Error(`could not seed share: ${id}`);
        }
        populated.add(social);
      }
      const options = await getOptions();
      const staging = new CoreContext(options, createTrace(clock));
      const tx = await staging.store.begin();
      try {
        for (const { owner, requester } of world.ignored) {
          if (owner === name) await staging.syncStore.writeIgnoredIdentity(tx, people.get(requester)!.signer.key, clock.now());
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback();
        throw error;
      }
      for (const chat of world.chats) {
        const read = chat.readUpTo[name] ?? 0;
        if (read > 0 && chat.members.includes(name)) {
          const thread = seedThread(chat.id, chat.members.map(member => people.get(member)!.signer.key));
          const message = chat.messages[read - 1];
          await staging.syncStore.writeChatRead(thread, {
            at: message.at, id: seedMessage(chat.id, read - 1, people.get(message.from)!.signer.key),
          });
        }
      }
      for (const key of peers.keys()) await staging.remember(key);
      await saveSettings(staging, { reachability: settings.reachability, audience: settings.presenceAudience });
      return {
        directory: { nameOf: (key: PeerKey) => peers.get(key) },
        async finish(peer: LocalPeer) {
          const apps = selected?.apps[name];
          const updated = await peer.profile.update({
            accent, ...(status === undefined ? {} : { status }),
            ...(apps ? { ext: Object.fromEntries(apps.map(app => [app, { v: 1 }])) } : {}),
          });
          if (!updated.ok) throw new Error(`could not seed profile: ${updated.reason}`);
          for (const block of selected?.blocks ?? []) {
            if (block.owner !== name) continue;
            const target = people.get(block.peer);
            if (!target) throw new Error(`unknown seed block target: ${block.peer}`);
            const blocked = await peer.manageFriend(target.signer.key, "block");
            if (!blocked.ok) throw new Error(`could not seed block: ${blocked.reason}`);
          }
        },
      };
    },
  };
}

export function castSeed(name: string, seedName?: string): Seed {
  return createSeed(castWorld, name, seedName);
}

/** prepares an isolated memory bootstrap for a testing transport. */
export function seedBootstrap(input: unknown, name: string, runtime: Pick<BootstrapPorts<P2PIdentity>, "clock" | "ids"> &
  Pick<PeerOptions, "limits" | "profileDisclosure"> & {
  readonly storage: "memory" | "indexeddb";
  transport(key: P2PIdentity): Transport | Promise<Transport>;
  chat?(material: BootstrapMaterial<P2PIdentity>): PeerOptions["chat"];
}, seedName?: string): Omit<BootstrapPorts<P2PIdentity>, "start"> & { start(material: BootstrapMaterial<P2PIdentity>): Promise<LocalPeer> } {
  if (runtime.storage !== "memory") throw new SeedBootstrapError("persistent_seed", "a seed requires memory storage");
  const seed = createSeed(input, name, seedName);
  const { clock, ids } = runtime;
  const secret_key = seed.secret();
  const signer = ed25519Signer(secret_key);
  const node_id = nodeIdFromPeerKey(signer.key);
  if (node_id === undefined) throw new Error("demo key cannot be used by the transport");
  let prepared: BootstrapMaterial<P2PIdentity> | undefined;
  const social = createMemorySocialStore(peerCoreSnapshot(signer.key));
  const ops = createMemoryDeviceOpStore();
  return {
    clock, ids,
    generate: async () => ({ key: { secret_key, node_id, created_at: clock.now() }, signer }),
    store: {
      async find() {
        prepared ??= {
          kind: "created", key: { secret_key, node_id, created_at: clock.now() }, identity: signer.key,
          ops: [await createGenesis(signer)], profile: seed.profile(),
        };
        return structuredClone(prepared);
      },
      async createIfAbsent() { return { ok: false, reason: "identity_exists" }; },
    },
    exclusive: run => run(),
    async start(material) {
      if (!prepared || prepared.identity !== material.identity) throw new Error("seed material is not prepared");
      await ops.put(material.identity, material.ops);
      const profile = seed.profile();
      let options: PeerOptions | undefined;
      const getOptions = async () => options ??= {
        identity: { key: material.identity, card: { displayName: profile.name, bio: profile.bio ?? "" } },
        store: social, devices: { identity: material.identity, ops },
        transport: await runtime.transport(material.key), signer, clock, ids, limits: runtime.limits,
        chat: runtime.chat?.(material), profileDisclosure: runtime.profileDisclosure,
      };
      const seeded = await seed.populate({ social, options: getOptions }, material, clock);
      options = await getOptions();
      const { peer } = assemblePeer({ ...options, directory: seeded.directory });
      try {
        await seeded.finish(peer);
      } catch (error) {
        await peer.close();
        throw error;
      }
      return peer;
    },
  };
}
