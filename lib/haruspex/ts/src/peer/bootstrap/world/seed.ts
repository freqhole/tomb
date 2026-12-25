import { sha256 } from "@noble/hashes/sha256.js";
import { z } from "zod";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createGenesis } from "../../../devices/statement.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import type { PeerKey } from "../../../identity/index.js";
import type { P2PIdentity } from "../../../identity/types.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { memberships, ownedGroups } from "../../../social/group/records.js";
import { ProfileRules } from "../../../social/profile/profile.js";
import { REACHABILITY } from "../../../social/profile/reachability.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import { GroupCardSchema } from "../../../protocol/codegen/schema.js";
import { createMemorySocialStore } from "../../../social/store/memory.js";
import { nodeIdFromPeerKey } from "../../../transport/node-key.js";
import type { Transport } from "../../../transport/ports.js";
import { assemblePeer, type PeerOptions } from "../../assemble.js";
import { CoreContext } from "../../core/context.js";
import { peerCoreSnapshot } from "../../core/ids.js";
import { saveSettings } from "../../core/presence/settings.js";
import { createTrace } from "../../core/trace.js";
import type { BootstrapMaterial, BootstrapPorts } from "../bootstrap.js";
import { seedSocial } from "./social.js";

const name = z.string().regex(/^[a-z][a-z0-9-]*$/);
const pair = { from: name, to: name };
const worldSchema = z.strictObject({
  version: z.literal(3),
  people: z.record(name, z.strictObject({
    name: z.string(), bio: z.string(), accent: z.int(), seed: name,
    status: z.strictObject({ text: z.string(), emoji: z.string().optional() }).optional(),
  })),
  friends: z.array(z.strictObject({ ...pair, tags: z.array(z.string()) })),
  requests: z.array(z.strictObject(pair)),
  groups: z.array(z.strictObject({
    name: z.string(),
    description: z.string(),
    accent: z.int(),
    owner: name,
    members: z.array(name),
    pendingInvitees: z.array(name),
    createdAt: UnixMillisSchema,
  })),
  settings: z.record(name, z.strictObject({
    reachability: z.enum(REACHABILITY),
    presenceAudience: z.enum(["friends", "everyone", "nobody"] satisfies readonly PresenceAudience[]),
  })),
});

// group ids are `group-` plus the lowercase name with spaces replaced by hyphens.
const groupId = (name: string) => `group-${name.toLowerCase().replaceAll(" ", "-")}`;
const groupInviteId = (id: string, invitee: string) => `invite-${id}-${invitee}`;

async function seedGroups(
  store: ReturnType<typeof createMemorySocialStore>,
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

export class SeedBootstrapError extends Error {
  constructor(readonly code: "persistent_seed" | "seed_ports_override" | "unknown_cast_name", message: string) {
    super(message);
    this.name = "SeedBootstrapError";
  }
}

/**
 * v1 demo secret: SHA-256 of UTF-8 "haruspex-cast:" followed by the seed label, with no
 * terminator. use the 32 digest bytes as the Ed25519 seed and the transport secret.
 * these keys are public and must never be used for persistent identities.
 */
const castSecret = (label: string) => sha256(`haruspex-cast:${label}`);

/** prepares an isolated memory bootstrap. the host supplies transport, not storage. */
export function seedBootstrap(input: unknown, name: string, runtime: Pick<BootstrapPorts<P2PIdentity>, "clock" | "ids"> &
  Pick<PeerOptions, "limits"> & {
  readonly storage: "memory" | "indexeddb";
  transport(key: P2PIdentity): Transport | Promise<Transport>;
}): BootstrapPorts<P2PIdentity> {
  if (runtime.storage !== "memory") throw new SeedBootstrapError("persistent_seed", "a seed requires memory storage");

  const world = worldSchema.parse(input);
  const names = Object.keys(world.people);
  if (!Object.hasOwn(world.people, name)) {
    throw new SeedBootstrapError("unknown_cast_name", `unknown cast name ${JSON.stringify(name)}; available: ${names.join(", ")}`);
  }
  const rules = new ProfileRules();
  const people = new Map(names.map(key => {
    const person = world.people[key];
    const display = rules.validateDisplayName(person.name);
    const bio = rules.validateBio(person.bio);
    const status = person.status === undefined ? undefined : rules.validateStatus(person.status);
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
  const relationships = [...world.friends, ...world.requests.map(request => ({ ...request, tags: undefined }))];
  const links = new Set<string>();
  for (const { from, to } of relationships) {
    const pair = [from, to].sort().join(":");
    if (from === to || !people.has(from) || !people.has(to) || links.has(pair)) {
      throw new Error(`invalid seed relationship: ${from} to ${to}`);
    }
    links.add(pair);
  }

  const { clock, ids } = runtime;
  const { signer, seed, status, profile: { name: displayName, bio, accent } } = people.get(name)!;
  const node_id = nodeIdFromPeerKey(signer.key);
  if (node_id === undefined) throw new Error("demo key cannot be used by the transport");
  const settings = world.settings[name];
  const generate = async () => ({
    key: { secret_key: castSecret(seed), node_id, created_at: clock.now() },
    signer,
  });

  async function prepare() {
    // cast members booting on the same UTC day agree on the pending request's signed deadline.
    const day = 86_400_000;
    const now = UnixMillisSchema.parse(Math.floor(clock.now() / day) * day);
    const { key } = await generate();
    const material: BootstrapMaterial<P2PIdentity> = {
      kind: "created", key, identity: signer.key, ops: [await createGenesis(signer)],
      profile: { name: displayName, bio, settings },
    };
    const snapshot = peerCoreSnapshot(signer.key);
    const social = createMemorySocialStore(snapshot);
    const replay = seedSocial(social, signer, now, snapshot.policy.relay.ttlDays);
    const peers = new Map<PeerKey, string>();
    for (const link of relationships) {
      const outgoing = link.from === name;
      if (!outgoing && link.to !== name) continue;
      const from = people.get(link.from)!;
      const to = people.get(link.to)!;
      const remote = outgoing ? to : from;
      await replay(`seed:${link.from}:${link.to}`, remote.signer, from.profile, to.profile, outgoing, link.tags);
      peers.set(remote.signer.key, remote.profile.name);
    }
    await seedGroups(social, world.groups, people, world.friends, name);
    const ops = createMemoryDeviceOpStore();
    await ops.put(material.identity, material.ops);
    return { material, social, ops, peers };
  }

  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  return {
    clock, ids, generate,
    store: {
      async find() {
        prepared ??= await prepare();
        return structuredClone(prepared.material);
      },
      async createIfAbsent() { return { ok: false, reason: "identity_exists" }; },
    },
    exclusive: run => run(),
    async start(material) {
      if (!prepared || prepared.material.identity !== material.identity) throw new Error("seed material is not prepared");
      const { social, ops, peers } = prepared;
      const transport = await runtime.transport(material.key);
      const options: PeerOptions = {
        identity: { key: material.identity, card: { displayName, bio } },
        store: social, devices: { identity: material.identity, ops },
        transport, signer, clock, ids, limits: runtime.limits,
        directory: { nameOf: key => peers.get(key) },
      };
      const staging = new CoreContext(options, createTrace(clock));
      for (const key of peers.keys()) await staging.remember(key);
      await saveSettings(staging, { reachability: settings.reachability, audience: settings.presenceAudience });
      const { peer } = assemblePeer(options);
      const updated = await peer.profile.update(status === undefined ? { accent } : { accent, status });
      if (!updated.ok) {
        await peer.close();
        throw new Error(`could not seed profile: ${updated.reason}`);
      }
      return peer;
    },
  };
}
