import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import { appGrantRecordFromWire } from "../access/grant.js";
import { outboundRequestFromWire } from "../core/model.js";
import {
  defaultPolicyBounds,
  defaultSocialPolicy,
} from "../policy/validate.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  claimIdForTarget,
  claimIdLookupKey,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
  lockTargetFor,
} from "../core/decision.js";
import {
  ResolveRequestEventSchema,
  SocialSnapshotSchema,
  type SocialScope,
} from "../core/contracts.js";
import { createMemorySocialStore } from "../store/memory.js";
import {
  SocialService,
  type SocialOriginBinding,
  type SocialOriginVerifier,
} from "./service.js";
import type { DecisionIds } from "../core/decision.js";
import type { UnixMillis } from "../core/primitives.js";

const localPeer = "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as PeerKey;
const requester = "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as PeerKey;
const relayPeer = "ed25519-v1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as PeerKey;

const grant = appGrantRecordFromWire({
  id: "calendar-friends-grant",
  rev: 0,
  updated_at: 1,
  deleted_at: null,
  v: 1,
  ext: {},
  extra: {},
  app: "calendar",
  scopes: [{ scope: { kind: "dataset", name: "friends" }, verb: "write" }],
  granted_at: 1,
  expires_at: null,
});

function snapshot(
  outboundRequests: ReturnType<typeof outboundRequestFromWire>[] = [],
  owner: PeerKey = localPeer,
  edges: unknown[] = [],
) {
  return SocialSnapshotSchema.parse({
    localPeer: owner,
    policy: defaultSocialPolicy(),
    edges,
    pendingRequests: [],
    outboundRequests,
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [grant],
    groupMemberships: null,
  });
}

function scope(
  peers: PeerKey[],
  recordKinds: string[],
  owner: PeerKey = localPeer,
): SocialScope {
  return {
    localPeer: owner,
    peers,
    recordKinds: recordKinds as SocialScope["recordKinds"],
    groupIds: [],
  };
}

function acceptedFriend(peer: PeerKey) {
  return friendEdgeSchema().parse({
    id: `friend-${peer}`,
    rev: 0,
    updated_at: 1,
    deleted_at: null,
    v: 1,
    peer_key: peer,
    peer_key_status: "resolved",
    iroh_node_id: null,
    status: "accepted",
    direction: "inbound",
    alias: null,
    tags: [],
    card: null,
    last_seen_at: null,
    created_at: 1,
    ext: {},
  });
}

function trustedOriginVerifier(
  proofToken: string,
  expectedBinding: SocialOriginBinding,
): SocialOriginVerifier {
  return {
    verify(proof, binding) {
      if (proof !== proofToken || JSON.stringify(binding) !== JSON.stringify(expectedBinding)) {
        return null;
      }
      return { binding, evidenceId: `local-test:${proofToken}` };
    },
  };
}

function ids(eventKey: string, eventKind: string, peer: PeerKey, requestId: string): DecisionIds {
  const target = lockTargetFor(peer, requestId, eventKind);
  return {
    eventKey,
    values: {
      [claimIdLookupKey(eventKey, eventKind, target)]: claimIdForTarget(target),
    },
  };
}

describe("social service composition", () => {
  it("replays an offline request and outcome across two owner stores through a trusted relay", async () => {
    const sender = `ed25519-v1:${"b".repeat(64)}` as PeerKey;
    const recipient = `ed25519-v1:${"d".repeat(64)}` as PeerKey;
    const relayHolder = `ed25519-v1:${"e".repeat(64)}` as PeerKey;
    const requestId = "offline-two-owner-request";
    const deadline = 100_000;
    const recordKinds = [
      "social_policy",
      "app_grant",
      "friend_edge",
      "pending_request",
      "outbound_request",
    ];
    const senderOutbound = outboundRequestFromWire({
      id: requestId,
      rev: 0,
      updated_at: 10,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: {},
      to: { key: recipient, card: null },
      sent_at: 10,
      expires_at: deadline,
      status: "pending",
    });
    const senderStore = createMemorySocialStore(
      snapshot([senderOutbound], sender, [acceptedFriend(relayHolder)]),
    );
    const recipientStore = createMemorySocialStore(
      snapshot([], recipient, [acceptedFriend(relayHolder)]),
    );
    const incoming = IncomingFriendRequestSchema.parse({
      request_id: requestId,
      from: sender,
      introduction: { name: "sender" },
      sent_at: 10,
      expires_at: deadline,
      relayed_by: relayHolder,
      source: "relayed",
    });
    const incomingBinding: SocialOriginBinding = {
      kind: "incoming_friend_request",
      immediateSender: relayHolder,
      target: recipient,
      event: incomingFriendRequestToWire(incoming),
    };
    const recipientService = new SocialService({
      store: recipientStore,
      caller: { app: "calendar" },
      originVerifier: trustedOriginVerifier("request-origin", incomingBinding),
    });
    const recipientScope = scope([sender, relayHolder], recordKinds, recipient);
    const incomingIds = ids("offline-request", "incoming_friend_request", sender, requestId);
    const requestDelivery = {
      target: recipient,
      originProof: "request-origin",
    };

    const noVerifierService = new SocialService({
      store: recipientStore,
      caller: { app: "calendar" },
    });
    const noVerifier = await noVerifierService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    );
    expect(noVerifier).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const wrongTarget = await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      { ...requestDelivery, target: sender },
    );
    expect(wrongTarget).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "relay_delivery.target" },
    });

    const wrongSender = await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      sender,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    );
    expect(wrongSender).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "authenticated_sender" },
    });

    const wrongOrigin = await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      { ...requestDelivery, originProof: "untrusted-origin" },
    );
    expect(wrongOrigin).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const alteredRequests = [
      { ...incoming, introduction: { ...incoming.introduction, name: "impostor" } },
      { ...incoming, introduction: { ...incoming.introduction, bio: "altered bio" } },
      { ...incoming, introduction: { ...incoming.introduction, avatar: "altered avatar" } },
      { ...incoming, introduction: { ...incoming.introduction, message: "altered message" } },
      { ...incoming, introduction: { ...incoming.introduction, accent: 123 } },
      { ...incoming, introduction: { ...incoming.introduction, via: "altered route" } },
      { ...incoming, introduction: { ...incoming.introduction, vouchedBy: [relayHolder] } },
      { ...incoming, sentAt: 11 as UnixMillis },
      { ...incoming, expiresAt: 99_999 as UnixMillis },
      { ...incoming, source: "gossip" as const },
    ];
    for (const altered of alteredRequests) {
      expect(await recipientService.handleFriendRelay(
        { type: "incoming_friend_request", event: altered },
        recipientScope,
        relayHolder,
        20 as UnixMillis,
        incomingIds,
        requestDelivery,
      )).toMatchObject({
        ok: false,
        error: { code: "invalid_record", field: "origin_provenance" },
      });
    }

    const mutatingVerifierService = new SocialService({
      store: recipientStore,
      caller: { app: "calendar" },
      originVerifier: {
        verify(_proof, binding) {
          if (binding.kind === "incoming_friend_request") {
            binding.event.introduction.name = "changed by verifier";
          }
          return { binding, evidenceId: "local-test:mutated-binding" };
        },
      },
    });
    expect(await mutatingVerifierService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    )).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const mismatchedVerifierService = new SocialService({
      store: recipientStore,
      caller: { app: "calendar" },
      originVerifier: {
        verify(_proof, binding) {
          if (binding.kind !== "incoming_friend_request") return null;
          return {
            binding: {
              ...binding,
              event: {
                ...binding.event,
                introduction: { ...binding.event.introduction, name: "wrong result" },
              },
            },
            evidenceId: "local-test:wrong-result",
          };
        },
      },
    });
    expect(await mismatchedVerifierService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    )).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const acceptedAtRecipient = await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    );
    expect(acceptedAtRecipient.ok).toBe(true);
    if (!acceptedAtRecipient.ok) return;
    expect(acceptedAtRecipient.value.decision.delta.claim?.decision).toBe("pending");
    expect(acceptedAtRecipient.value.decision.delta.claim?.id).toBe(
      claimIdForTarget(lockTargetFor(incoming.from, incoming.requestId, "incoming_friend_request")),
    );

    const redeliveryAtRecipient = await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: incoming },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    );
    expect(redeliveryAtRecipient).toEqual(acceptedAtRecipient);
    expect(await recipientService.handleFriendRelay(
      { type: "incoming_friend_request", event: alteredRequests[0]! },
      recipientScope,
      relayHolder,
      20 as UnixMillis,
      incomingIds,
      requestDelivery,
    )).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const recipientDecision = await recipientService.resolveFriendRequest(
      ResolveRequestEventSchema.parse({
        request_id: requestId,
        peer: sender,
        outcome: "accepted",
        resolver_profile: { name: "recipient" },
      }),
      recipientScope,
      30 as UnixMillis,
      ids("recipient-resolution", "resolve_request", sender, requestId),
    );
    expect(recipientDecision.ok).toBe(true);
    if (!recipientDecision.ok) return;
    expect(recipientDecision.value.outcome).toMatchObject({
      requestId,
      from: recipient,
      resolvedBy: recipient,
      outcome: "accepted",
      requestDeadline: deadline,
    });

    const senderScope = scope([recipient, relayHolder], recordKinds, sender);
    const beforeOutcome = await senderStore.begin();
    expect((await beforeOutcome.load(senderScope)).outboundRequests[0]?.status).toBe("pending");
    await beforeOutcome.rollback();

    const outcomeBinding: SocialOriginBinding = {
      kind: "friend_request_outcome",
      immediateSender: relayHolder,
      target: sender,
      event: friendRequestOutcomeEventToWire(recipientDecision.value.outcome),
    };
    const senderService = new SocialService({
      store: senderStore,
      caller: { app: "calendar" },
      originVerifier: trustedOriginVerifier("outcome-origin", outcomeBinding),
    });
    const outcomeIds = ids("offline-outcome", "friend_request_outcome", recipient, requestId);
    const outcomeDelivery = {
      target: sender,
      originProof: "outcome-origin",
    };
    const noOutcomeVerifier = await new SocialService({
      store: senderStore,
      caller: { app: "calendar" },
    }).handleFriendRelay(
      { type: "friend_request_outcome", event: recipientDecision.value.outcome },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      outcomeDelivery,
    );
    expect(noOutcomeVerifier).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    const wrongOutcomeTarget = await senderService.handleFriendRelay(
      { type: "friend_request_outcome", event: recipientDecision.value.outcome },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      { ...outcomeDelivery, target: recipient },
    );
    expect(wrongOutcomeTarget).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "relay_delivery.target" },
    });

    const wrongOutcomeOrigin = await senderService.handleFriendRelay(
      { type: "friend_request_outcome", event: recipientDecision.value.outcome },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      { ...outcomeDelivery, originProof: "untrusted-origin" },
    );
    expect(wrongOutcomeOrigin).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });

    for (const altered of [
      { ...recipientDecision.value.outcome, outcome: "rejected" as const },
      { ...recipientDecision.value.outcome, resolvedAt: 31 as UnixMillis },
    ]) {
      expect(await senderService.handleFriendRelay(
        { type: "friend_request_outcome", event: altered },
        senderScope,
        relayHolder,
        40 as UnixMillis,
        outcomeIds,
        outcomeDelivery,
      )).toMatchObject({
        ok: false,
        error: { code: "invalid_record", field: "origin_provenance" },
      });
    }

    const deliveredOutcome = await senderService.handleFriendRelay(
      { type: "friend_request_outcome", event: recipientDecision.value.outcome },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      outcomeDelivery,
    );
    expect(deliveredOutcome.ok).toBe(true);
    if (!deliveredOutcome.ok) return;
    expect(deliveredOutcome.value.decision.delta.claim?.decision).toBe("accepted");

    const redeliveredOutcome = await senderService.handleFriendRelay(
      { type: "friend_request_outcome", event: recipientDecision.value.outcome },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      outcomeDelivery,
    );
    expect(redeliveredOutcome).toEqual(deliveredOutcome);
    expect(await senderService.handleFriendRelay(
      {
        type: "friend_request_outcome",
        event: { ...recipientDecision.value.outcome, outcome: "rejected" },
      },
      senderScope,
      relayHolder,
      40 as UnixMillis,
      outcomeIds,
      outcomeDelivery,
    )).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "origin_provenance" },
    });
    const afterOutcome = await senderStore.begin();
    expect((await afterOutcome.load(senderScope)).outboundRequests[0]?.status).toBe("accepted");
    await afterOutcome.rollback();
  });

  it("uses a social claim for duplicate relayed requests without requiring inbox delivery", async () => {
    const requestId = "relayed-request-1";
    const event = IncomingFriendRequestSchema.parse({
      request_id: requestId,
      from: requester,
      introduction: {
        name: "requester",
        bio: null,
        avatar: null,
        accent: null,
        message: "hello",
        via: null,
        vouched_by: null,
      },
      sent_at: 10,
      expires_at: 86_400_010,
      relayed_by: relayPeer,
      source: "relayed",
    });
    const deliveryScope = scope(
      [requester, relayPeer],
      ["social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request"],
    );
    const deliveryIds = ids("delivery-request-1", "incoming_friend_request", requester, requestId);
    const store = createMemorySocialStore(snapshot([], localPeer, [acceptedFriend(relayPeer)]));
    const caller = { app: "calendar" };
    const originBinding: SocialOriginBinding = {
      kind: "incoming_friend_request",
      immediateSender: relayPeer,
      target: localPeer,
      event: incomingFriendRequestToWire(event),
    };
    const originVerifier = trustedOriginVerifier("request-origin", originBinding);
    const delivery = { target: localPeer, originProof: "request-origin" };
    const firstInstance = new SocialService({
      store,
      caller,
      policyBounds: defaultPolicyBounds(),
      originVerifier,
    });
    const secondInstance = new SocialService({ store, caller, originVerifier });

    const first = await firstInstance.handleFriendRelay(
      { type: "incoming_friend_request", event },
      deliveryScope,
      relayPeer,
      100 as UnixMillis,
      deliveryIds,
      delivery,
    );
    const replay = await secondInstance.handleFriendRelay(
      { type: "incoming_friend_request", event },
      deliveryScope,
      relayPeer,
      100 as UnixMillis,
      deliveryIds,
      delivery,
    );

    expect(first.ok).toBe(true);
    expect(replay).toEqual(first);
    const transaction = await store.begin();
    const stored = await transaction.load(deliveryScope);
    await transaction.rollback();
    expect(stored.pendingRequests).toHaveLength(1);
    expect(stored.pendingRequests[0]?.request_id).toBe(requestId);
  });

  it("applies a request outcome to a matching outbound request in the same claimed path", async () => {
    const requestId = "outbound-request-1";
    const outbound = outboundRequestFromWire({
      id: requestId,
      rev: 0,
      updated_at: 10,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: {},
      to: { key: relayPeer, card: null },
      sent_at: 10,
      expires_at: 2_000,
      status: "pending",
    });
    const event = FriendRequestOutcomeEventSchema.parse({
      request_id: requestId,
      from: relayPeer,
      resolved_by: relayPeer,
      outcome: "accepted",
      resolved_at: 100,
      request_deadline: 2_000,
    });
    const deliveryScope = scope(
      [relayPeer],
      ["social_policy", "app_grant", "friend_edge", "outbound_request"],
    );
    const store = createMemorySocialStore(snapshot([outbound]));
    const service = new SocialService({ store, caller: { app: "calendar" } });
    const result = await service.handleFriendRelay(
      { type: "friend_request_outcome", event },
      deliveryScope,
      relayPeer,
      100 as UnixMillis,
      ids("delivery-outcome-1", "friend_request_outcome", relayPeer, requestId),
    );

    expect(result.ok).toBe(true);
    const transaction = await store.begin();
    const stored = await transaction.load(deliveryScope);
    await transaction.rollback();
    expect(stored.outboundRequests[0]).toMatchObject({
      id: requestId,
      rev: 1,
      status: "accepted",
    });
  });

  it("rejects a relay whose payload identity differs from its authenticated sender", async () => {
    const requestId = "spoofed-relay-request";
    const event = IncomingFriendRequestSchema.parse({
      request_id: requestId,
      from: requester,
      introduction: { name: "requester" },
      sent_at: 10,
      expires_at: 1_000,
      relayed_by: requester,
      source: "relayed",
    });
    const deliveryScope = scope(
      [requester, relayPeer],
      ["social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request"],
    );
    const store = createMemorySocialStore(snapshot());
    const service = new SocialService({ store, caller: { app: "calendar" } });
    const result = await service.handleFriendRelay(
      { type: "incoming_friend_request", event },
      deliveryScope,
      relayPeer,
      100 as UnixMillis,
      ids("delivery-spoofed", "incoming_friend_request", requester, requestId),
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: "invalid_record", field: "authenticated_sender" },
    });
  });

  it("denies writes when no persisted app grant is in scope", async () => {
    const event = IncomingFriendRequestSchema.parse({
      request_id: "missing-grant-request",
      from: requester,
      introduction: { name: "requester" },
      sent_at: 10,
      expires_at: 1_000,
      relayed_by: null,
      source: "direct",
    });
    const deliveryScope = scope(
      [requester],
      ["social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request"],
    );
    const noGrantSnapshot = SocialSnapshotSchema.parse({
      ...snapshot(),
      appGrants: [],
    });
    const store = createMemorySocialStore(noGrantSnapshot);
    const service = new SocialService({ store, caller: { app: "calendar" } });
    const result = await service.handleFriendRelay(
      { type: "incoming_friend_request", event },
      deliveryScope,
      requester,
      100 as UnixMillis,
      ids("delivery-missing-grant", "incoming_friend_request", requester, event.requestId),
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "store",
        error: { code: "unavailable", detail: "social write authorization denied" },
      },
    });
  });
});
