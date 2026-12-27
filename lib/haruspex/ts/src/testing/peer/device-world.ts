import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import type { DeviceOp, DeviceOpStatement } from "../../devices/ops.js";
import { DeviceRulesTooNew, deriveDeviceSet } from "../../devices/replay/index.js";
import { createAddKey, createGenesis, createIdentityRetired, createRemoveKey, deviceOpId, deviceOpStatementBytes } from "../../devices/statement.js";
import type { PeerKey } from "../../identity/index.js";
import { deviceViews } from "../../panel/view-models/devices.js";
import type { PeerDeviceLink, PeerLinkOffer, PeerResult } from "../../peer/peer.js";
import type { PeerChatOptions } from "../../peer/chat.js";
import type { PeerOptions } from "../../peer/assemble.js";
import { bindingFor } from "../../peer/core/proof.js";
import { encodeWire, type WireMessage } from "../../peer/core/relay/session.js";
import type { FriendRequestMessage } from "../../protocol/messages.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { statementBytes } from "../../social/request/origin.js";
import { addressIdentity, cast, castAddressSigner, castByKey, castKey, castSigner, isCastAddress } from "./cast.js";
import { previousPeers, type DeclaredScenario } from "./declared.js";
import type { CastAddress, ScenarioView } from "./types.js";
import { buildAddressWorld } from "./world.js";
import type { SealedChatWorld } from "./chat/adapter.js";

export async function buildDeviceWorld(
  scenario: DeclaredScenario<CastAddress>,
  chat?: (name: CastAddress) => PeerChatOptions,
  chatWorld?: SealedChatWorld,
  chatReader?: (name: CastAddress) => PeerOptions["chatReader"],
) {
  const { cast: names, peers: setups } = scenario;
  const identities = [...new Set(names.map(addressIdentity))];
  const key = (name: CastAddress) => castAddressSigner(name).key;
  const addresses = new Map(names.map((name) => [key(name), name]));
  const label = (key: PeerKey) => addresses.get(key) ?? castByKey(key)?.name ?? key;
  const history = new Map<PeerKey, readonly DeviceOp[]>();
  const stores = new Map(names.map((name) => [name, createMemoryDeviceOpStore()]));
  for (const identity of identities) {
    const signer = castSigner(identity);
    const ops = [await createGenesis(signer)];
    for (const name of names) {
      if (name === identity || addressIdentity(name) !== identity || setups?.[name]?.linked === false) continue;
      ops.push(await createAddKey(signer.key, signer, castAddressSigner(name), [ops.at(-1)!.id], UnixMillisSchema.parse(0)));
    }
    history.set(signer.key, ops);
  }
  for (const [name, ops] of stores) {
    const own = addressIdentity(name);
    for (const identity of new Set([own, ...(setups?.[name]?.knows ?? [])])) {
      const ref = castKey(identity);
      const held = history.get(ref);
      if (held === undefined) throw new Error(`no device history for ${identity}`);
      await ops.put(ref, held);
    }
  }
  // the host wipe port: counts calls; `eraseDevice` checks the count.
  const wipes = new Map<CastAddress, number>();
  const world = buildAddressWorld(names, previousPeers(scenario), setups, (name) => {
    const own = addressIdentity(name);
    const siblings = names.filter((peer) => peer !== name && addressIdentity(peer) === own);
    return {
      devices: { identity: castKey(own), ops: stores.get(name)! },
      wipe: async () => { wipes.set(name, (wipes.get(name) ?? 0) + 1); },
      ...(siblings.length > 0 ? { sync: { siblings: siblings.filter((peer) => setups?.[peer]?.linked !== false).map(key) } } : {}),
      ...(chat && { chat: chat(name) }),
      ...(chatReader && { chatReader: chatReader(name) }),
    };
  }, chatWorld);

  const offers = new Map<CastAddress, PeerLinkOffer>();
  const links = new Map<CastAddress, PeerLinkOffer["link"] | PeerDeviceLink>();
  const expectedResult = (result: PeerResult | PeerResult<PeerLinkOffer | PeerDeviceLink>, refused: unknown) => {
    if (!result.ok && result.reason === refused) return { ok: true as const };
    if (result.ok && refused === undefined) return { ok: true as const };
    return { ok: false as const, error: result.ok ? `expected refusal: ${String(refused)}` : JSON.stringify(result) };
  };
  const linkCommand = async (name: CastAddress, command: string, args: Readonly<Record<string, unknown>>) => {
    const devices = world.peers[name].devices;
    if (command === "openLinkOffer") {
      const opened = await devices.openLinkOffer({ ttlMs: typeof args.ttlMs === "number" ? args.ttlMs : undefined });
      if (opened.ok) {
        offers.set(name, opened.value);
        links.set(name, opened.value.link);
      }
      return expectedResult(opened, args.refused);
    }
    if (command === "linkFromOffer") {
      const offer = isCastAddress(args.from) ? offers.get(args.from) : undefined;
      if (offer === undefined) throw new Error("expected a device with an open offer");
      const linked = await devices.linkNewDevice(offer.text);
      if (linked.ok) links.set(name, linked.value);
      return expectedResult(linked, args.refused);
    }
    const link = links.get(name);
    if (link === undefined) throw new Error("no link on this device");
    link.confirm(args.ok !== false);
    return { ok: true as const };
  };

  for (const name of names) {
    const adapter = world.adapters[name];
    const signer = castAddressSigner(name);
    const identity = castKey(addressIdentity(name));
    const ops = stores.get(name)!;
    const send = async (target: CastAddress, message: WireMessage, unreachable = false) => {
      const dialed = await world.network.transportFor(signer.key).dial(key(target));
      if (!dialed.ok) return unreachable && dialed.error.kind === "unreachable" ? { ok: true as const }
        : { ok: false as const, error: `device probe dial failed: ${dialed.error.kind}` };
      try {
        if (unreachable) return { ok: false as const, error: "expected the device to be unreachable" };
        await dialed.stream.send(encodeWire(message));
        return { ok: true as const };
      } finally {
        dialed.stream.close();
      }
    };
    world.adapters[name] = {
      ...adapter,
      async run(command: string, args: Readonly<Record<string, unknown>>) {
        if (command === "retirementNotice") {
          if (!isCastAddress(args.to)) return { ok: false as const, error: "expected a retirement recipient" };
          const held = await ops.list(identity);
          const { heads } = await deriveDeviceSet(identity, held);
          const op = await createIdentityRetired(identity, signer, heads, world.clock.now());
          return send(args.to, { type: "haruspex:device-ops", v: 1, identity, ops: [
            ...held, args.forged === true
              ? { ...op, signature: await castSigner("sluggo").sign(deviceOpStatementBytes(op.statement)) }
              : op,
          ] }, args.unreachable === true);
        }
        if (command === "learnDeviceHistory") {
          if (!isCastAddress(args.from) || addressIdentity(args.from) !== addressIdentity(name) || !stores.has(args.from)) {
            return { ok: false as const, error: "expected a declared device of this identity" };
          }
          await ops.put(identity, await stores.get(args.from)!.list(identity));
          return { ok: true as const };
        }
        if (command === "eraseDevice" || command === "destroyIdentity" || command === "wipeLocal") {
          let progress = 0;
          const devices = world.peers[name].devices;
          const result = await (command === "wipeLocal" ? devices.wipeLocal() : devices[command](() => { progress += 1; }));
          const actual = result.ok ? { report: {
            notified: Object.fromEntries(result.value.notified.map(({ peer, to, outcome }) => [label(peer), [to, outcome]])),
            backup: Object.fromEntries(result.value.backup.map(({ hub, outcome }) => [label(hub), outcome])),
            progress, wiped: result.value.wiped,
          } } : { refused: result.reason };
          const sorted = (value: unknown) => JSON.stringify(value, (_, inner: unknown) =>
            inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort()) : inner);
          const count = wipes.get(name) ?? 0;
          return sorted(actual) === sorted(args) && count === Number(result.ok) ? { ok: true as const }
            : { ok: false as const, error: `expected ${sorted(args)}, got ${sorted(actual)} after ${count} wipes` };
        }
        if (["linkDevice", "removeDevice", "restoreDevice", "recordStaleRemovals", "recordNewerRules"].includes(command)) {
          const member = args.device;
          if (!isCastAddress(member) || addressIdentity(member) !== addressIdentity(name) || !stores.has(member)) {
            return { ok: false as const, error: "expected a declared device of this identity" };
          }
          const devices = world.peers[name].devices;
          if (command === "restoreDevice" || (command === "removeDevice" && args.stale !== true)) {
            return expectedResult(await devices[command](key(member)), args.refused);
          }
          const held = await ops.list(identity);
          const { heads } = await deriveDeviceSet(identity, args.stale === true || command === "recordStaleRemovals"
            ? history.get(identity)! : held);
          const now = world.clock.now();
          if (command === "recordNewerRules") {
            const statement: DeviceOpStatement = {
              identity, kind: "remove_key", by: signer.key, key: key(member), deps: heads, at: now, rules: 2,
            };
            const bytes = deviceOpStatementBytes(statement);
            await ops.put(identity, [{ statement, id: deviceOpId(bytes), signature: await signer.sign(bytes) }]);
            return { ok: true as const };
          }
          if (command === "recordStaleRemovals") {
            if (!isCastAddress(args.at) || addressIdentity(args.at) !== addressIdentity(name) || !stores.has(args.at)) {
              return { ok: false as const, error: "expected an authority store of this identity" };
            }
            const count = Number(args.count);
            if (!Number.isInteger(count) || count < 1 || count > 65) {
              return { ok: false as const, error: "expected one to 65 stale operations" };
            }
            const incoming = await Promise.all(Array.from({ length: count }, (_, i) =>
              createRemoveKey(identity, signer, key(member), heads, UnixMillisSchema.parse(now + i + 1))));
            const result = await stores.get(args.at)!.add(identity, incoming);
            if (result.invalid.length || result.refused.length !== args.refused) {
              return { ok: false as const, error: `unexpected quota result: ${result.refused.length} refused` };
            }
            return { ok: true as const };
          }
          const operation = command === "linkDevice"
            ? await createAddKey(identity, signer, castAddressSigner(member), heads, now)
            : await createRemoveKey(identity, signer, key(member), heads, now);
          if ((await deriveDeviceSet(identity, [...held, operation])).rejected.some(({ id }) => id === operation.id)) {
            return { ok: false as const, error: "device operation was rejected" };
          }
          await ops.put(identity, [operation]);
          if (command === "linkDevice") await stores.get(member)!.put(identity, [...held, operation]);
          return { ok: true as const };
        }
        if (command === "deviceHeartbeat" || command === "deviceStatement" || command === "deviceOps") {
          if (!isCastAddress(args.to) || !isCastAddress(args.as ?? name)) {
            return { ok: false as const, error: "device probe expects cast addresses" };
          }
          const author = castKey(addressIdentity(isCastAddress(args.as) ? args.as : name));
          const held = await ops.list(identity);
          const authority = args.authority === "none" ? undefined
            : args.authority === "genesis" ? held.filter(({ statement }) => statement.kind === "genesis") : held;
          if (command === "deviceOps") {
            return send(args.to, { type: "haruspex:device-ops", v: 1, identity: author, ops: authority ?? [] }, args.unreachable === true);
          }
          if (command === "deviceHeartbeat") {
            return send(args.to, { type: "heartbeat", v: 1, nodeId: author, username: cast[addressIdentity(name)].name });
          }
          const target = castKey(addressIdentity(args.to));
          const request: FriendRequestMessage = {
            type: "friend-request", v: 1, fromNodeId: author, fromUsername: cast[addressIdentity(name)].name,
            requestId: typeof args.id === "string" ? args.id : `${name}:device-probe`,
          };
          const binding = bindingFor(author, target, request, world.clock.now())!;
          return send(args.to, {
            ...request, authority,
            signature: { ...await signer.sign(statementBytes(binding)), ...(signer.key !== author && { by: signer.key }) },
          });
        }
        if (command === "openLinkOffer" || command === "linkFromOffer" || command === "confirmLink") {
          try {
            return await linkCommand(name, command, args);
          } catch (error) {
            return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
          }
        }
        return adapter.run(command, args);
      },
      async idle() {
        await adapter.idle?.();
        await links.get(name)?.idle();
      },
      async view(): Promise<ScenarioView> {
        const { devices, connection, self } = await world.peers[name].snapshot();
        const deviceSets: Record<string, NonNullable<ScenarioView["deviceSets"]>[string]> = {};
        const deviceSetsRulesTooNew: string[] = [];
        const identities = await ops.identities();
        const storedAuthority = identities.map(label);
        for (const ref of identities) {
          const held = await ops.list(ref);
          try {
            const { devices, retired } = await deriveDeviceSet(ref, held);
            const keys = (wanted: string) => devices.filter(({ status }) => status === wanted).map(({ key }) => label(key));
            deviceSets[label(ref)] = { active: keys("active"), suspended: keys("suspended"), removed: keys("removed"), storedOps: held.length, retired };
          } catch (error) {
            if (!(error instanceof DeviceRulesTooNew)) throw error;
            deviceSetsRulesTooNew.push(label(ref));
          }
        }
        const held = await Promise.all(names.map(async (ref) =>
          (await world.held[name].forTarget(key(ref), 1)).length ? [ref] : []));
        const presenceTransitions = world.trace[name].flatMap((event) =>
          event.kind === "presence" ? [{ peer: label(event.peer), online: event.online }] : []);
        const link = links.get(name);
        const state = link?.state();
        return {
          ...await adapter.view(), connection, devices, profile: self, deviceViews: deviceViews(devices), wipes: wipes.get(name) ?? 0,
          deviceSets, deviceSetsRulesTooNew, storedAuthority, presenceTransitions, relayHeldFor: held.flat(),
          ...(state && link && {
            link: { phase: state.phase, ...(state.phase === "failed" && { reason: state.reason }), words: link.words() ?? [] },
          }),
        };
      },
    };
  }
  return world;
}
