import { importLinkBundle } from "../../devices/link/bundle.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import type { BootstrapMaterial, BootstrapPorts, BootstrapStore } from "../../peer/bootstrap/bootstrap.js";
import { createPeerCoreStore } from "../../peer/core/ids.js";
import { createPeer, type PeerFromLinkOptions } from "../../peer/peer.js";
import { castAddressSigner, createSeqIds } from "../peer/cast.js";
import { createManualClock } from "../peer/clock.js";
import { createLoopbackNetwork } from "../peer/loopback.js";
import type { CastAddress } from "../peer/types.js";

export function createMemoryBootstrapStore<Key>(initial?: BootstrapMaterial<Key>): BootstrapStore<Key> {
  let record = structuredClone(initial);
  return {
    async find() { return structuredClone(record); },
    async createIfAbsent(material) {
      if (record !== undefined) return { ok: false, reason: "identity_exists" };
      record = structuredClone(material);
      return { ok: true };
    },
  };
}

/** browser-safe loopback ports; each device gets its own persisted material and peer storage. */
export function createBootstrapTestPorts(address: CastAddress, options?: {
  clock?: ReturnType<typeof createManualClock>;
  network?: ReturnType<typeof createLoopbackNetwork>;
  store?: BootstrapStore<CastAddress>;
}) {
  const clock = options?.clock ?? createManualClock();
  const network = options?.network ?? createLoopbackNetwork({ clock });
  const store = options?.store ?? createMemoryBootstrapStore<CastAddress>();
  const ops = createMemoryDeviceOpStore();
  let social: ReturnType<typeof createPeerCoreStore> | undefined;
  let avatarPending = true;
  let card: PeerFromLinkOptions["card"] | undefined;
  const ids = createSeqIds(address);

  async function linkedOptions(material: Extract<BootstrapMaterial<CastAddress>, { kind: "linked" }>) {
    const store = social ??= createPeerCoreStore(material.identity);
    if (!card) {
      const { profile } = await importLinkBundle(store, material.bundle, material.identity);
      card = { displayName: profile?.name ?? "", bio: profile?.bio ?? "" };
    }
    return { store, card };
  }

  const ports = {
    clock, ids, store,
    async generate() { return { key: address, signer: castAddressSigner(address) }; },
    exclusive: (run) => run(),
    async start(material) {
      const signer = castAddressSigner(material.key);
      await ops.put(material.identity, material.ops);
      const options: Omit<PeerFromLinkOptions, "ids"> = material.kind === "linked"
        ? await linkedOptions(material)
        : {
          store: social ??= createPeerCoreStore(material.identity),
          card: { displayName: material.profile.name, bio: material.profile.bio ?? "" },
          reachability: material.profile.settings?.reachability,
          presence: { audience: material.profile.settings?.presenceAudience },
        };
      const { card, ...settings } = options;
      const peer = createPeer({
        ...settings, identity: { key: material.identity, card },
        transport: network.transportFor(signer.key), signer, clock, ids,
        devices: { identity: material.identity, ops },
      });
      if (avatarPending && material.kind === "created" && material.profile.avatar !== undefined) {
        const updated = await peer.profile.update({ avatar: material.profile.avatar });
        if (!updated.ok) {
          await peer.close();
          throw new Error(`initial avatar update failed: ${updated.reason}`);
        }
        avatarPending = false;
      }
      return peer;
    },
    link: {
      async prepare(signer) {
        const transport = network.transportFor(signer.key);
        network.setOnline(signer.key, true);
        return { transport, discard: () => network.setOnline(signer.key, false) };
      },
      options: linkedOptions,
    },
  } satisfies BootstrapPorts<CastAddress>;
  return { ports, network };
}
