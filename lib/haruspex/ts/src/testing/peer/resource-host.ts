// loopback counterpart for Rust-hosted resources; the TS peer only implements the member side.
import type { DeviceOptions } from "../../devices/ops.js";
import { isBarred } from "../../devices/resolve.js";
import type { PeerKey } from "../../identity/index.js";
import { requesterStatusReply } from "../../knock/requester.js";
import { acceptKnock, denyKnock, ignoreKnock } from "../../knock/responder.js";
import { scopeEqual } from "../../knock/rows.js";
import type { KnockStore } from "../../knock/types.js";
import { encodeRequesterKnockOutcomeV1 } from "../../protocol/client/requester-knock.js";
import type { KnockResult } from "../../peer/access.js";
import { addressedScope, checkIntent, directText } from "../../peer/core/admission.js";
import { replyAppAccess } from "../../peer/core/app-access.js";
import { addressedApp, createAppData, decodeAppData } from "../../peer/core/app-data.js";
import { createDeviceDirectory, isFriend } from "../../peer/core/devices/directory.js";
import { acknowledgeRemoval, removalProof } from "../../peer/core/devices/exchange.js";
import { scopeFor } from "../../peer/core/ids.js";
import { hasJoinedApp } from "../../peer/core/joined-apps.js";
import { frameType } from "../../peer/core/reachability/frame.js";
import { decodeWire, encodeWire } from "../../peer/core/relay/session.js";
import type { Clock } from "../../peer/ports.js";
import type { SocialStore } from "../../social/core/contracts.js";
import { liveEdge } from "../../social/friend/edge.js";
import { readRequestProfile, REQUEST_PROFILE_KEY } from "../../social/profile/contact-profile.js";
import { claimOf, createAdmissionLedger, type AdmissionClaim } from "../../relay/admission/ledger.js";
import type { Transport } from "../../transport/ports.js";
import { castKey } from "./cast.js";
import type { PeerSetup } from "./declared.js";

export const hasResourceSetup = (setup?: PeerSetup) => setup?.resourcePolicies !== undefined ||
  setup?.blockedResources !== undefined || setup?.removedResources !== undefined;

export function createFixtureResourceHost(
  setup: PeerSetup, store: SocialStore, knocks: KnockStore, clock: Clock, transport: Transport,
  devices: DeviceOptions, settle: () => Promise<void>,
) {
  const { identity } = devices;
  const now = () => Math.floor(clock.now() / 1000);
  const resources = new Map(Object.entries(setup.resourcePolicies ?? {}).map(([app, policy]) => [app, {
    policy, grants: new Map<PeerKey, { role: "viewer" | "member"; expiresAt: number }>(),
    excluded: new Set([...(setup.blockedResources?.[app] ?? []), ...(setup.removedResources?.[app] ?? [])].map(castKey)),
  }]));
  const appData = createAppData(clock);
  // the host's one outcome per signed request id; a knock only ever records pending here.
  const ledger = createAdmissionLedger<"pending">();
  async function read(peers: readonly PeerKey[]) {
    const tx = await store.begin();
    try {
      return await tx.load(scopeFor(identity, peers));
    } finally {
      await tx.rollback();
    }
  }
  const directory = createDeviceDirectory({ clock, read, readSender: (peer) => read([peer]), emergent() {} }, devices);
  const standing = async (peer: PeerKey) => liveEdge(await read([peer]), peer)?.status;
  const live = (grant?: { expiresAt: number }) => grant !== undefined && grant.expiresAt > now();
  const available = () => setup.reachability !== "nobody";
  // mirrors answerAppAccess: a sibling or barred device stays silent, an unproven person has no access.
  async function accessOf(device: PeerKey, app: string) {
    const resource = resources.get(app);
    if (!resource) return undefined;
    const sender = await directory.resolve(device, true);
    if (isBarred(sender) || sender.kind === "own_sibling") return undefined;
    if (sender.kind !== "friend") return false;
    const from = sender.identity;
    return !resource.excluded.has(from) && await standing(device) !== "blocked" &&
      await standing(from) !== "blocked" && live(resource.grants.get(from));
  }

  return {
    appData,
    ledger,
    transport: {
      ...transport,
      onStream: (handler) => transport.onStream((device, stream) => handler(device, {
        ...stream,
        async *frames() {
          let opening = true;
          for await (const frame of stream.frames()) {
            const type = frameType(frame);
            const first = opening;
            opening = false;
            if (type === "haruspex:device-ops" && available()) {
              const message = decodeWire(frame);
              if (message?.type === "haruspex:device-ops") {
                const { identity, ops } = message;
                const removal = removalProof(message);
                const status = await standing(identity);
                if ((first || ops.length === 1) && removal && status !== "blocked" && !isFriend(status) &&
                    [...resources.values()].some((resource) => live(resource.grants.get(identity)))) {
                  if (await standing(device) !== "blocked" && await directory.learn(identity, ops, device, true) &&
                      ops.length === 1) {
                    await acknowledgeRemoval(stream, identity, removal);
                  }
                  continue;
                }
              }
            }
            if (type === "haruspex:app-access-request" && first && available() &&
                await replyAppAccess(frame, stream, (app) => accessOf(device, app))) return;
            const app = addressedApp(type);
            const resource = app === undefined ? undefined : resources.get(app);
            const request = type === "knock-request" ? decodeWire(frame) : undefined;
            if ((!app || !resource) && (request?.type !== "knock-request" || request.app === undefined)) {
              yield frame;
              continue;
            }
            if (!available()) return;
            const sender = await directory.resolve(device, true);
            if (isBarred(sender)) return;
            const sibling = sender.kind === "own_sibling";
            const from = sibling ? identity : sender.kind === "friend" ? sender.identity : device;
            const status = await standing(from);
            if (status === "blocked") return;
            if (app && resource) {
              if (resource.excluded.has(from)) return;
              if (sibling || (sender.kind === "friend" && live(resource.grants.get(from)))) {
                const data = decodeAppData(frame);
                if (data) appData.deliver(from, app, data.body);
              } else if (!resource.grants.has(from) && await hasJoinedApp(store, app, from)) {
                yield frame;
              }
              continue;
            }
            if (request?.type !== "knock-request" || request.app === undefined || request.nodeId !== from || sibling ||
                sender.kind !== "friend" || request.scope.kind !== "resource" || request.scope.resourceId !== request.app) return;
            const hosted = resources.get(request.app);
            if (!hosted || hosted.excluded.has(from) || hosted.policy.knock === "off" ||
                (hosted.policy.knock === "friends" && !isFriend(status))) return;
            const id = request.knockId;
            let claim: AdmissionClaim | undefined;
            const checked = await checkIntent(request.ext, {
              scope: addressedScope(identity, transport.self, request.ext, request.app), op: "knock",
              role: request.scope.requestedRole, applicant: from, device,
            }, directText(request.ext, request.message), clock.now());
            if (checked.kind === "verified" && checked.intent.id === id) claim = claimOf(checked.intent, true);
            else if (checked.kind !== "absent") return;
            // one request id, one request: a changed copy under a known id is refused.
            const held = claim && ledger.entry(claim);
            if (claim && held && held.fingerprint !== claim.fingerprint) return;
            const existing = await knocks.getKnock(id);
            if (existing && (existing.direction !== "inbound" || existing.nodeId !== from ||
                existing.metadata?.app !== request.app || !scopeEqual(existing.scope, request.scope) ||
                existing.message !== request.message)) return;
            if (!existing) {
              const profile = readRequestProfile(request.ext?.[REQUEST_PROFILE_KEY]);
              if (!await knocks.mergeKnock({
                id, nodeId: from, direction: "inbound", scope: request.scope, message: request.message,
                createdAt: clock.now(), status: "pending", decisions: [],
                metadata: { app: request.app, ...(profile && { [REQUEST_PROFILE_KEY]: profile }) },
              })) return;
              if (claim) ledger.record(claim, "pending");
            }
            await stream.send(encodeWire(existing && existing.status !== "pending"
              ? encodeRequesterKnockOutcomeV1(requesterStatusReply(existing))
              : { type: "knock-ack", v: 1, knockId: id, ackerNodeId: identity }));
          }
        },
      })),
    } satisfies Transport,
    async canSend(app: string, to: PeerKey) {
      const resource = resources.get(app);
      if (resource === undefined) return true;
      if (!available() || await standing(to) === "blocked" || resource.excluded.has(to)) return false;
      if (to === identity) return true;
      return resource.grants.has(to) ? live(resource.grants.get(to)) : hasJoinedApp(store, app, to);
    },
    roles(nameOf: (id: string) => string) {
      return Object.fromEntries([...resources].map(([app, { grants }]) =>
        [app, Object.fromEntries([...grants].map(([identity, { role }]) => [nameOf(identity), role]))]));
    },
    async answer(app: string, args: Readonly<Record<string, unknown>>): Promise<KnockResult> {
      const resource = resources.get(app);
      const row = (await knocks.listPending()).find((row) => row.direction === "inbound" && row.metadata?.app === app);
      if (!resource || !row) return { ok: false, reason: "not_found", detail: "no pending app knock" };
      if (!(await directory.active(identity)).includes(transport.self)) {
        return { ok: false, reason: "refused", detail: "inactive authority device" };
      }
      if (args.decision === "ignore") {
        await ignoreKnock(knocks, row.id);
        return { ok: true };
      }
      if (args.decision !== "accept" && args.decision !== "deny") {
        return { ok: false, reason: "refused", detail: "invalid knock decision" };
      }
      // inbound rows only use the canonical transport identity checked above.
      const member = row.nodeId as PeerKey;
      let decided;
      if (args.decision === "accept") {
        const role = args.role ?? (row.scope.kind === "resource" ? row.scope.requestedRole : undefined) ?? "viewer";
        if (role === "admin" || role === "root") return { ok: false, reason: "strong_required", detail: "requires strong authorization" };
        const expiresAt = args.expiresAt ?? Infinity;
        if ((role !== "member" && role !== "viewer") || typeof expiresAt !== "number" || expiresAt <= now() ||
            resource.excluded.has(member)) return { ok: false, reason: "refused", detail: "invalid app grant" };
        decided = await acceptKnock(knocks, row.id, () => {
          resource.grants.set(member, { role, expiresAt });
          return { grantedRole: role };
        }, identity, clock.now());
      } else {
        decided = await denyKnock(knocks, row.id, identity, clock.now());
      }
      const reply = encodeWire(encodeRequesterKnockOutcomeV1(requesterStatusReply(decided)));
      for (const device of await directory.active(member)) {
        const dialed = await transport.dial(device);
        if (!dialed.ok) continue;
        try {
          await dialed.stream.send(reply);
        } finally {
          dialed.stream.close();
        }
      }
      await settle();
      return { ok: true };
    },
  };
}
