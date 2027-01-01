import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import type { Effect, EffectReport, SocialScope, SocialStore } from "../core/contracts.js";
import { SocialStoreError } from "../core/contracts.js";
import { claimIdLookupKey, lockTargetFor, requestIdLookupKey, type DecisionIds, type Introduction } from "../core/decision.js";
import { appGrantRecordFromWire } from "../access/grant.js";
import { createMemorySocialStore } from "../store/memory.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import type { UnixMillis } from "../core/primitives.js";
import { SocialService } from "./service.js";
import type { EffectExecutor } from "./support.js";

const local = `ed25519-v1:${"a".repeat(64)}` as PeerKey;
const remote = `ed25519-v1:${"b".repeat(64)}` as PeerKey;
const introduction: Introduction = {
  name: "me", bio: null, avatar: null, accent: null, message: null, via: null, vouchedBy: null,
};
const scope: SocialScope = {
  localPeer: local,
  peers: [local, remote],
  recordKinds: ["social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request"],
  groupIds: [],
};

function snapshot(edges: unknown[] = []) {
  return {
    localPeer: local,
    policy: defaultSocialPolicy(),
    edges,
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [appGrantRecordFromWire({
      id: "grant", rev: 0, updated_at: 1, deleted_at: null, v: 1, ext: {}, extra: {}, app: "tester",
      scopes: [{ scope: { kind: "dataset", name: "friends" }, verb: "write" }],
      granted_at: 1, expires_at: null,
    })],
    groupMemberships: null,
  } as never;
}

function ids(eventKey: string, requestId: string): DecisionIds {
  const target = lockTargetFor(remote, requestId, "send_friend_request");
  return {
    eventKey,
    values: {
      [claimIdLookupKey(eventKey, "send_friend_request", target)]: `claim-${requestId}`,
      [requestIdLookupKey(eventKey)]: requestId,
    },
  };
}

function recorder(status: "completed" | "failed" = "completed") {
  const calls: Effect[][] = [];
  const executor: EffectExecutor = {
    async execute(effects) {
      calls.push([...effects]);
      return effects.map((effect): EffectReport => ({
        type: "executed",
        receipt: { effectId: effect.id, status },
      }));
    },
  };
  return { calls, executor };
}

function service(store: SocialStore, executor?: EffectExecutor) {
  return new SocialService({ store, caller: { app: "tester" }, ...(executor ? { effects: executor } : {}) });
}

const send = (svc: SocialService, eventKey: string, requestId: string) =>
  svc.sendFriendRequest({ to: remote, introduction }, scope, 1000 as UnixMillis, ids(eventKey, requestId));

describe("send effects through the service", () => {
  it("claims first, sends once, then finalizes with the report", async () => {
    const store = createMemorySocialStore(snapshot());
    const { calls, executor } = recorder();
    const result = await send(service(store, executor), "e1", "r1");
    expect(result).toMatchObject({
      ok: true,
      value: {
        outcome: { kind: "sent", requestId: "r1" },
        result: { effectReports: [{ receipt: { status: "completed" } }] },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]?.kind).toMatchObject({ type: "send", to: remote });
    const tx = await store.begin();
    expect((await tx.load(scope)).outboundRequests).toMatchObject([{ id: "r1", status: "pending" }]);
    await tx.rollback();
  });

  it("a failed send still finalizes and keeps the request", async () => {
    const store = createMemorySocialStore(snapshot());
    const { executor } = recorder("failed");
    const result = await send(service(store, executor), "e1", "r1");
    expect(result).toMatchObject({
      ok: true,
      value: { result: { effectReports: [{ receipt: { status: "failed" } }] } },
    });
    const tx = await store.begin();
    expect((await tx.load(scope)).outboundRequests).toHaveLength(1);
    await tx.rollback();
  });

  it("an executor that throws is a failed send, not a failed decision", async () => {
    const store = createMemorySocialStore(snapshot());
    const result = await send(service(store, { execute: () => Promise.reject(new Error("down")) }), "e1", "r1");
    expect(result).toMatchObject({
      ok: true,
      value: { result: { effectReports: [{ receipt: { status: "failed" } }] } },
    });
  });

  it("replaying the same ids creates no second record and no second send", async () => {
    const store = createMemorySocialStore(snapshot());
    const { calls, executor } = recorder();
    const svc = service(store, executor);
    const first = await send(svc, "e1", "r1");
    const second = await send(svc, "e1", "r1");
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
    const tx = await store.begin();
    expect((await tx.load(scope)).outboundRequests).toHaveLength(1);
    await tx.rollback();
  });

  it("new ids while a request is live return the existing request without a send", async () => {
    const store = createMemorySocialStore(snapshot());
    const { calls, executor } = recorder();
    const svc = service(store, executor);
    await send(svc, "e1", "r1");
    const again = await send(svc, "e2", "r2");
    expect(again).toMatchObject({ ok: true, value: { outcome: { kind: "existing", requestId: "r1" } } });
    expect(calls).toHaveLength(1);
  });

  it("refuses a blocked peer with a typed outcome and no send", async () => {
    const blocked = {
      id: "edge", rev: 0, updated_at: 1, deleted_at: null, v: 1, peer_key: remote,
      peer_key_status: "resolved", iroh_node_id: null, status: "blocked", direction: "inbound",
      alias: null, tags: [], card: null, last_seen_at: null, created_at: 1, ext: {},
    };
    const store = createMemorySocialStore(snapshot([blocked]));
    const { calls, executor } = recorder();
    const result = await send(service(store, executor), "e1", "r1");
    expect(result).toMatchObject({ ok: true, value: { outcome: { kind: "refused", reason: "blocked" } } });
    expect(calls).toHaveLength(0);
  });

  it("without an executor a decision with effects is refused and leaves no claim", async () => {
    const store = createMemorySocialStore(snapshot());
    const result = await send(service(store), "e1", "r1");
    expect(result).toMatchObject({ ok: false, error: { code: "store" } });
    const tx = await store.begin();
    expect(await tx.loadClaim("claim-r1" as never)).toBeUndefined();
    await tx.rollback();
  });

  it("a claim left pending by a crash is finished by re-sending its effects", async () => {
    const inner = createMemorySocialStore(snapshot());
    let begins = 0;
    let failFrom = 1;
    const flaky: SocialStore = {
      async begin() {
        begins++;
        if (begins > failFrom) throw new SocialStoreError("unavailable", "crashed before finalizing");
        return inner.begin();
      },
    };
    const { calls, executor } = recorder();
    const crashed = await send(service(flaky, executor), "e1", "r1");
    expect(crashed).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);

    failFrom = Number.POSITIVE_INFINITY;
    const recovered = await send(service(flaky, executor), "e1", "r1");
    expect(recovered).toMatchObject({ ok: true, value: { outcome: { kind: "sent", requestId: "r1" } } });
    expect(calls).toHaveLength(2);
    const tx = await inner.begin();
    expect((await tx.load(scope)).outboundRequests).toHaveLength(1);
    await tx.rollback();
  });
});
