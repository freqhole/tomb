import { createBootstrap, type BootstrapPorts } from "@freqhole/haruspex/peer/bootstrap";
import { createPeer, createPeerSocialSnapshot, type PeerOptions } from "@freqhole/haruspex/peer";
import type { BootstrapMaterial } from "@freqhole/haruspex/peer/bootstrap";
import { ed25519Signer, type P2PIdentity } from "@freqhole/haruspex/identity";
import { createMemorySocialStore } from "@freqhole/haruspex/social";
import { nodeIdFromPeerKey } from "@freqhole/haruspex/transport";
import { buildWorld, createMemoryBootstrapStore, createSeqIds } from "@freqhole/haruspex/testing";

export const welcomeCast = ["nancy", "sluggo", "fritzi", "rollo"] as const;
type CastWorld = ReturnType<typeof buildWorld>;
type StoryPeer = CastWorld["peers"][keyof CastWorld["peers"]];

function createWelcomeBootstrap(world: CastWorld) {
  const ids = createSeqIds("welcome-local-user");
  const ports = {
    store: createMemoryBootstrapStore<P2PIdentity>(),
    clock: world.clock,
    ids,
    async generate() {
      const secret_key = crypto.getRandomValues(new Uint8Array(32));
      const signer = ed25519Signer(secret_key);
      const node_id = nodeIdFromPeerKey(signer.key);
      if (!node_id) throw new Error("could not create the local peer node id");
      return { key: { secret_key, node_id, created_at: world.clock.now() }, signer };
    },
    async start(material: BootstrapMaterial<P2PIdentity>) {
      const signer = ed25519Signer(material.key.secret_key);
      const transportKey = signer.key as unknown as Parameters<
        typeof world.network.transportFor
      >[0];
      return createPeer({
        identity: {
          key: material.identity,
          card: {
            displayName: material.kind === "created" ? material.profile.name : "",
            bio: material.kind === "created" ? (material.profile.bio ?? "") : "",
          },
        },
        store: createMemorySocialStore(createPeerSocialSnapshot(material.identity)),
        transport: world.network.transportFor(transportKey) as unknown as PeerOptions["transport"],
        signer,
        clock: world.clock as unknown as PeerOptions["clock"],
        ids: ids as unknown as PeerOptions["ids"],
        reachability:
          material.kind === "created" ? material.profile.settings?.reachability : undefined,
        presence:
          material.kind === "created" && material.profile.settings?.presenceAudience
            ? { audience: material.profile.settings.presenceAudience }
            : undefined,
      } as unknown as PeerOptions);
    },
    exclusive: <T>(run: () => Promise<T>) => run(),
  };
  return createBootstrap(ports as unknown as BootstrapPorts<P2PIdentity>);
}

function autoAccept(
  peers: Readonly<Record<(typeof welcomeCast)[number], StoryPeer>>,
  clock: CastWorld["clock"],
) {
  let closed = false;
  const scheduled = new Set<string>();
  const timers: (() => void)[] = [];
  const responses: unknown[] = [];

  const watch = async (peer: StoryPeer) => {
    if (closed) return;
    const snapshot = await peer.snapshot();
    for (const request of snapshot.requests.incoming) {
      const key = `${peer.key}:${request.id}`;
      if (request.status !== "pending" || scheduled.has(key)) continue;
      scheduled.add(key);
      timers.push(
        clock.schedule((clock.now() + 1_000) as ReturnType<typeof clock.now>, () => {
          void peer.respondToRequest(request.id, "accept").then((result) => {
            responses.push(result);
          });
        }),
      );
    }
  };

  const subscriptions = Object.values(peers).map((peer) => {
    const unsubscribe = peer.subscribe(() => {
      void watch(peer);
    });
    void watch(peer);
    return unsubscribe;
  });

  return {
    scheduledCount: () => scheduled.size,
    latestResponse: () => responses.at(-1),
    close() {
      closed = true;
      subscriptions.forEach((unsubscribe) => unsubscribe());
      timers.forEach((cancel) => cancel());
    },
  };
}

export function createWelcomeWorld() {
  const world = buildWorld(welcomeCast);
  const autoAcceptor = autoAccept(world.peers, world.clock);
  const bootstrap = createWelcomeBootstrap(world);
  return { ...world, bootstrap, autoAcceptor };
}

export async function settleWelcomeWorld(world: ReturnType<typeof createWelcomeWorld>) {
  for (let round = 0; round < 3; round++) {
    await world.network.settle();
    const state = world.bootstrap.state();
    await Promise.all([
      ...Object.values(world.peers).map((peer) => peer.idle()),
      ...(state.phase === "ready" ? [state.peer.idle()] : []),
    ]);
  }
  await world.network.settle();
}

export async function closeWelcomeWorld(world: ReturnType<typeof createWelcomeWorld>) {
  world.autoAcceptor.close();
  const state = world.bootstrap.state();
  const local = state.phase === "ready" ? state.peer.close() : Promise.resolve();
  await Promise.all([local, ...Object.values(world.peers).map((peer) => peer.close())]);
}
