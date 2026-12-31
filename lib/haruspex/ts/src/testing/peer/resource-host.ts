// loopback counterpart for Rust-hosted resources; the TS peer only implements the member side.
import type { DeviceOptions } from "../../devices/ops.js";
import { isBarred } from "../../devices/resolve.js";
import type { PeerKey } from "../../identity/index.js";
import { requesterStatusReply } from "../../knock/requester.js";
import { acceptKnock, denyKnock, ignoreKnock } from "../../knock/responder.js";
import { scopeEqual } from "../../knock/rows.js";
import type { KnockRecord, KnockStore } from "../../knock/types.js";
import { FREQHOLE_ROLE_HIERARCHY, hasAtLeastRole } from "../../permissions/index.js";
import type { InviteRequest } from "../../protocol/codegen/schema.js";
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
import { ADMISSION_SUITE, decodeOffer, issueOffer } from "../../relay/admission/offer.js";
import { ADMISSION_HEADER_BYTES, decodeRequest, MAX_LIFETIME_MS, type Opened } from "../../relay/admission/request.js";
import {
  generateKeyPair, offerSelection, openSealed, selectors, verifyBinding, type KeyPair,
} from "../../relay/admission/seal.js";
import { fromBase64url } from "../../identity/foundation/base64url.js";
import type { Signer } from "../../identity/signing.js";
import type { LocalAdminAuthority } from "../../peer/admin.js";
import type { RelayAdmission } from "../../peer/core/context.js";
import type { Transport } from "../../transport/ports.js";
import { castKey } from "./cast.js";
import type { PeerSetup } from "./declared.js";
import { sendAppAdded } from "./probe.js";
import { MAX_UNIX_MILLIS } from "../../social/core/primitives.js";

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);

type GrantRole = "viewer" | "member";
type FixtureInvite = { readonly role: GrantRole; readonly maxUses: number; useCount: number; readonly expiresAt?: number };

/** a pending knock row sent by `from` (its transport key or the identity it carried); any row without `from`. */
export const sentBy = (row: KnockRecord, from?: PeerKey) =>
  from === undefined || row.nodeId === from || row.metadata?.identity === from;

export const hasResourceSetup = (setup?: PeerSetup) => setup?.resourcePolicies !== undefined ||
  setup?.blockedResources !== undefined || setup?.removedResources !== undefined;

export function createFixtureResourceHost(
  setup: PeerSetup, store: SocialStore, knocks: KnockStore, clock: Clock, transport: Transport,
  devices: DeviceOptions, settle: () => Promise<void>, signer?: Signer,
) {
  const { identity } = devices;
  const now = () => Math.floor(clock.now() / 1000);
  const resources = new Map(Object.entries(setup.resourcePolicies ?? {}).map(([app, policy]) => [app, {
    policy, grants: new Map<PeerKey, { role: GrantRole; expiresAt: number; grantedAt?: number }>(),
    excluded: new Set([...(setup.blockedResources?.[app] ?? []), ...(setup.removedResources?.[app] ?? [])].map(castKey)),
    invites: new Map<string, FixtureInvite>(),
  }]));
  const appData = createAppData(clock);
  // the app-added notices already sent, one per grant, as the rust outbox ids keep them.
  const noticed = new Set<string>();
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

  /**
   * the rust fixture host's in-memory `answer_on` order: an unknown code or app, or a blocked or removed
   * caller learns nothing; a live member at the code's role or higher joins without a use; then the
   * code's own state, and a redeem spends one use and writes the grant.
   */
  async function answerInvite(device: PeerKey, { op, resourceId, code }: InviteRequest) {
    const unavailable = { status: "unavailable" as const, bound: false };
    const resource = resources.get(resourceId);
    const invite = resource?.invites.get(code);
    const sender = await directory.resolve(device, true);
    if (!resource || !invite || isBarred(sender) || sender.kind === "own_sibling") return unavailable;
    const caller = sender.kind === "friend" ? sender.identity : device;
    if (resource.excluded.has(caller) || await standing(device) === "blocked" ||
        await standing(caller) === "blocked") return unavailable;
    const grant = resource.grants.get(caller);
    if (grant && live(grant) && hasAtLeastRole(FREQHOLE_ROLE_HIERARCHY, grant.role, invite.role)) {
      return { status: "joined" as const, role: grant.role, bound: false };
    }
    const status = invite.expiresAt !== undefined && now() > invite.expiresAt ? "expired" as const
      : invite.maxUses > 0 && invite.useCount >= invite.maxUses ? "used_up" as const : "available" as const;
    if (op === "inspect" || status !== "available") {
      return { status, role: invite.role, ...(invite.expiresAt !== undefined && { expiresAt: invite.expiresAt }), bound: false };
    }
    invite.useCount += 1;
    resource.grants.set(caller, { role: invite.role, expiresAt: Infinity });
    return { status: "joined" as const, role: invite.role, bound: false };
  }

  // the sealing key per hosted app, delegated to one relay hub; only the current generation opens.
  const sealing = new Map<string, {
    readonly keyPair: KeyPair; readonly generation: number; readonly createdAt: number; readonly validUntil: number;
    readonly relay: { readonly app: string; readonly key: PeerKey }; readonly offer: string;
  }>();
  async function rotate(app: string, relay: { readonly app: string; readonly key: PeerKey }) {
    if (signer === undefined) return;
    const keyPair = generateKeyPair();
    const generation = (sealing.get(app)?.generation ?? 0) + 1;
    const createdAt = clock.now();
    const validUntil = createdAt + MAX_LIFETIME_MS;
    const scope = { endpoint: identity, app };
    const offer = await issueOffer(
      { scope, suite: ADMISSION_SUITE, publicKey: keyPair.publicKey, generation, validUntilMs: validUntil },
      { scope, relay, validUntilMs: validUntil }, (bytes) => signer.sign(bytes));
    if (offer !== undefined) sealing.set(app, { keyPair, generation, createdAt, validUntil, relay, offer });
  }

  /** the full text of a request first taken in shortened (D22) replaces the cut text and card. */
  async function fillShortened(
    existing: KnockRecord, claim: AdmissionClaim, held: { readonly full: boolean } | undefined,
    message: string, card: unknown,
  ): Promise<void> {
    if (!claim.full || held === undefined || held.full) return;
    const { [REQUEST_PROFILE_KEY]: _old, ...metadata } = existing.metadata ?? {};
    await knocks.replacePendingText(existing.id, message, card === undefined || card === null
      ? metadata : { ...metadata, [REQUEST_PROFILE_KEY]: card });
  }

  /** a held knock enters the same checks and ledger a direct app knock meets. true: done with it. */
  async function heldKnock({ intent, shortened, text }: Opened): Promise<boolean> {
    if (!available()) return false;
    const hosted = resources.get(intent.app);
    const from = intent.applicant as PeerKey;
    if (!hosted || hosted.excluded.has(from) || hosted.policy.knock === "off") return true;
    const status = await standing(from);
    if (status === "blocked" || (hosted.policy.knock === "friends" && !isFriend(status))) return true;
    const claim = claimOf(intent, !shortened);
    const held = ledger.entry(claim);
    if (held && held.fingerprint !== claim.fingerprint) return true;
    const scope = { kind: "resource" as const, resourceId: intent.app, ...(intent.role && { requestedRole: intent.role }) };
    const existing = await knocks.getKnock(intent.id);
    if (existing) {
      if (existing.direction === "inbound" && existing.nodeId === from && existing.metadata?.app === intent.app &&
          scopeEqual(existing.scope, scope)) {
        await fillShortened(existing, claim, held, text.message, text.card);
        ledger.record(claim, "pending");
      }
      return true;
    }
    if (await knocks.mergeKnock({
      id: intent.id, nodeId: from, direction: "inbound", scope, message: text.message,
      createdAt: clock.now(), status: "pending", decisions: [],
      metadata: { app: intent.app, ...(text.card && { [REQUEST_PROFILE_KEY]: text.card }) },
    })) ledger.record(claim, "pending");
    return true;
  }

  /** the authority's side of sealed admission copies: rotation, the hubs to pull and opening. */
  const admission: RelayAdmission = {
    async refresh(relays) {
      if (signer === undefined) return [];
      const hub = relays.find(({ key }) => key !== identity);
      const hubs = new Set<PeerKey>();
      for (const app of resources.keys()) {
        const key = sealing.get(app);
        if (hub !== undefined && (key === undefined || key.relay.key !== hub.key || key.relay.app !== hub.app ||
            clock.now() - key.createdAt >= (key.validUntil - key.createdAt) / 2)) await rotate(app, hub);
        const relay = sealing.get(app)?.relay.key;
        if (relay !== undefined) hubs.add(relay);
      }
      return [...hubs];
    },
    async receive(hub, item) {
      const sealed = item.suite === ADMISSION_SUITE ? fromBase64url(item.payload) : undefined;
      const opened = sealed && await openCopy(sealed, hub);
      // a malformed copy, or one sealed to a retired key, is dropped.
      // a held invite redeem is not taken here yet: invites are answered on a direct stream only.
      return opened?.intent.op === "knock" ? await heldKnock(opened) : true;
    },
  };

  /** opens a sealed copy with the live key of the app whose relay hub held it. */
  async function openCopy(sealed: Uint8Array, hub: PeerKey): Promise<Opened | undefined> {
    const selected = selectors(sealed);
    if (selected === undefined) return undefined;
    const now = clock.now();
    for (const [app, key] of sealing) {
      if (key.relay.key !== hub) continue;
      const scope = { endpoint: identity, app };
      const offer = await decodeOffer(key.offer, scope, now);
      const selection = offer.ok ? offerSelection(offer.value) : undefined;
      if (!offer.ok || selection === undefined || !same(selection.recipient, selected.recipient) ||
          !same(selection.delegation, selected.delegation)) continue;
      const binding = await verifyBinding(selection, offer.value, now);
      const plaintext = binding.ok ? await openSealed(binding.value, key.keyPair, sealed, now) : undefined;
      const opened = plaintext?.ok
        ? await decodeRequest(plaintext.value, sealed.subarray(0, ADMISSION_HEADER_BYTES), scope) : undefined;
      return opened?.ok ? opened.value : undefined;
    }
    return undefined;
  }

  /** the host ACL for its own resources, so a relay hub can check a delegating authority's live role. */
  const adminAuthority: LocalAdminAuthority = {
    async withResource(resource, run) {
      const hosted = resource.kind === "app" ? resources.get(resource.id) : undefined;
      if (hosted === undefined) return undefined;
      return await run({
        identity,
        async roleOf(person) {
          if (person === identity || hosted.excluded.has(person)) return null;
          const grant = hosted.grants.get(person);
          return grant !== undefined && live(grant) ? grant.role : null;
        },
        relayHoldFor: async () => hosted.policy.relay?.holdFor ?? "members",
        dispatch: { dispatchOrThrow: async () => { throw new Error("the fixture host has no admin dispatch"); } },
      });
    },
  };

  return {
    appData,
    ledger,
    admission,
    adminAuthority,
    /** the live admission evidence for a hosted app, as its friend profile would carry it. */
    offer: (app: string) => sealing.get(app)?.offer,
    /** test hooks: open a copy a relay hub holds, and take an opened copy as a pull would. */
    openHeld: (payload: Uint8Array, hub: PeerKey) => openCopy(payload, hub),
    takeHeld: (opened: Opened) => heldKnock(opened),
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
            if (type === "invite-request" && available()) {
              const request = decodeWire(frame);
              if (request?.type === "invite-request") {
                const { requestId, resourceId } = request;
                await stream.send(encodeWire({
                  type: "invite-reply", v: 1, requestId, resourceId, ...await answerInvite(device, request),
                }));
                continue;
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
            const filling = existing !== null && claim !== undefined && claim.full && held !== undefined && !held.full;
            if (existing && (existing.direction !== "inbound" || existing.nodeId !== from ||
                existing.metadata?.app !== request.app || !scopeEqual(existing.scope, request.scope) ||
                (existing.message !== request.message && !filling))) return;
            if (existing && claim && filling) {
              await fillShortened(existing, claim, held, request.message,
                readRequestProfile(request.ext?.[REQUEST_PROFILE_KEY]));
              ledger.record(claim, "pending");
            }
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
    /** `maxUses` 0 is unlimited; the expiry is kept in seconds, as the rust fixture host keeps it. */
    createInvite(app: string, code: string, role: GrantRole, maxUses: number, ttlMs?: number) {
      const resource = resources.get(app);
      if (!resource) return { ok: false as const, error: "peer hosts no such fixture resource" };
      const expiresAt = ttlMs === undefined ? undefined : Math.floor((clock.now() + ttlMs) / 1000);
      resource.invites.set(code, { role, maxUses, useCount: 0, ...(expiresAt !== undefined && { expiresAt }) });
      return { ok: true as const };
    },
    /** marks a live grant removed, as the host admin would; a later redeem or knock sees it. */
    removeMember(app: string, member: PeerKey) {
      const resource = resources.get(app);
      if (!resource?.grants.has(member) || resource.excluded.has(member)) return { ok: false as const, error: "no live member to remove" };
      resource.excluded.add(member);
      return { ok: true as const };
    },
    /** an explicit admin grant, as the rust fixture host's `add_member`: a live grant stays as it is. */
    addMember(app: string, member: PeerKey, role: GrantRole) {
      const resource = resources.get(app);
      if (!resource) return { ok: false as const, error: "peer hosts no such fixture resource" };
      if (resource.excluded.has(member)) return { ok: false as const, error: "member is blocked from this resource" };
      if (!live(resource.grants.get(member))) resource.grants.set(member, { role, expiresAt: Infinity, grantedAt: now() });
      return { ok: true as const };
    },
    /**
     * the rust `notify_app_added` and its outbox send, run inline: one `app-added` notice per
     * grant, skipped with an open knock; an older build's refusal ends it without a failure.
     */
    async notifyAdded(app: string, member: PeerKey): Promise<boolean> {
      const resource = resources.get(app);
      if (!resource) throw new Error("app is not hosted here");
      const grant = resource.grants.get(member);
      if (member === identity || resource.excluded.has(member) || !grant || !live(grant)) return false;
      if ((await knocks.listPending()).some((row) =>
        row.direction === "inbound" && row.status === "pending" && row.metadata?.app === app && sentBy(row, member))) return false;
      const id = `app-added:${app}:${member}:${grant.grantedAt ?? 0}`;
      if (noticed.has(id)) return false;
      noticed.add(id);
      for (const device of await directory.active(member)) {
        const reply = await sendAppAdded(transport, identity, device,
          { sourceItemId: id, app, from: identity, to: member, expiresAt: MAX_UNIX_MILLIS });
        if (reply === "taken") break;
      }
      await settle();
      return true;
    },
    async answer(app: string, args: Readonly<Record<string, unknown>>, from?: PeerKey): Promise<KnockResult> {
      const resource = resources.get(app);
      const row = (await knocks.listPending()).find((row) =>
        row.direction === "inbound" && row.metadata?.app === app && sentBy(row, from));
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
