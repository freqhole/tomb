import { describe, expect, it, vi } from "vitest";

import { acceptKnock, denyKnock } from "./responder.js";
import { KnockConflictError } from "./index.js";
import {
  acceptDecision,
  abortNextWrite,
  denyDecision,
  deferred,
  inbound,
  makeStore,
  rawRow,
  setupKnockStoreTestEnvironment,
} from "../testing/knock/idb.test-helpers.js";
import type { CreateKnockInput, KnockRecord } from "./types.js";

setupKnockStoreTestEnvironment();

describe("durable IndexedDB decisions", () => {
  it("allows only one concurrent accept to invoke policy, after the start marker commits", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());
    const entered = deferred<void>();
    const finish = deferred<void>();
    const policy = vi.fn(async (received: KnockRecord) => {
      expect(received).toEqual(record);
      expect(await rawRow()).toMatchObject({
        __haruspexK1ClaimState: "may_have_started",
        __haruspexK1ClaimDecision: expect.objectContaining({ byNodeId: "first" }),
      });
      entered.resolve();
      await finish.promise;
      return { grantedRole: "admin", grantedResourceIds: ["doc-1", "doc-2"] };
    });
    const first = acceptKnock(store, record.id, policy, "first");
    await entered.promise;
    await expect(acceptKnock(makeStore(), record.id, policy, "second")).rejects.toThrow(/claim/);
    finish.resolve();
    const accepted = await first;

    expect(policy).toHaveBeenCalledTimes(1);
    expect(accepted).toMatchObject({
      status: "accepted",
      processedBy: "first",
      grantedResourceIds: ["doc-1", "doc-2"],
      decisions: [{
        outcome: "accepted",
        byNodeId: "first",
        grantedRole: "admin",
        at: accepted.processedAt,
      }],
    });
    expect(Object.keys(accepted).some((key) => key.startsWith("__haruspex"))).toBe(false);
    expect(await makeStore().getKnock(record.id)).toEqual(accepted);
  });

  it("does not allow denial to overtake an acceptance whose callback is running", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const entered = deferred<void>();
    const finish = deferred<void>();
    const policy = vi.fn(async () => {
      entered.resolve();
      await finish.promise;
      return {};
    });
    const accept = acceptKnock(store, "knock", policy, "acceptor");
    await entered.promise;
    await expect(denyKnock(makeStore(), "knock", "denier")).rejects.toThrow(/cannot be denied/);
    finish.resolve();
    expect((await accept).status).toBe("accepted");
    expect(policy).toHaveBeenCalledTimes(1);
  });

  it("lets a concurrent denial win atomically without invoking the acceptance callback", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const policy = vi.fn(() => ({}));
    const results = await Promise.allSettled([
      denyKnock(makeStore(), "knock", "denier"),
      acceptKnock(store, "knock", policy, "acceptor"),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(policy).not.toHaveBeenCalled();
    const saved = await makeStore().getKnock("knock");
    expect(saved).toMatchObject({ status: "denied", processedBy: "denier" });
    expect(saved?.decisions).toEqual([{
      byNodeId: "denier", outcome: "denied", at: saved?.processedAt,
    }]);
    expect(await rawRow()).not.toHaveProperty("__haruspexK1ClaimId");
    expect(saved).not.toHaveProperty("reason");
  });

  it("ignores locally without recording a decision or allowing a later resolution", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());
    const ignored = await store.ignoreKnock(record.id);
    expect(ignored).toMatchObject({
      status: "pending",
      dismissedAt: expect.any(Number),
      decisions: [],
    });
    expect(await makeStore().getKnock(record.id)).toEqual(ignored);
    expect(await store.listPending()).toEqual([]);
    expect(await store.listAll()).toEqual([ignored]);
    await expect(store.claimDecision(record.id, acceptDecision)).resolves.toBeNull();
    await expect(store.denyDecision(record.id, denyDecision)).rejects.toThrow(/cannot be denied/);
    await expect(store.createKnock(inbound("retry"))).rejects.toThrow(KnockConflictError);
  });

  it("serializes ignore against decline so exactly one local action wins", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const [ignored, declined] = await Promise.allSettled([
      store.ignoreKnock("knock"),
      store.denyDecision("knock", denyDecision),
    ]);
    expect([ignored.status, declined.status].sort()).toEqual(["fulfilled", "rejected"]);
    const saved = await makeStore().getKnock("knock");
    if (ignored.status === "fulfilled") {
      expect(saved).toMatchObject({ status: "pending", dismissedAt: expect.any(Number), decisions: [] });
      expect(await makeStore().listPending()).toEqual([]);
    } else {
      expect(saved).toMatchObject({ status: "denied", decisions: [denyDecision] });
      expect(saved).not.toHaveProperty("dismissedAt");
    }
  });

  it.each(["not_started", "may_have_started"] as const)(
    "keeps a %s claim on reopen and never replays it",
    async (state) => {
      const store = makeStore();
      await store.createKnock(inbound());
      const claimId = await store.claimDecision("knock", acceptDecision);
      expect(claimId).toEqual(expect.any(String));
      if (state === "may_have_started") {
        expect(await store.markMayHaveStarted("knock", claimId!)).toBe(true);
      }
      const reopened = makeStore();
      const policy = vi.fn(() => ({}));
      await expect(acceptKnock(reopened, "knock", policy, "retry")).rejects.toThrow(/claim/);
      await expect(denyKnock(reopened, "knock", "retry")).rejects.toThrow();
      await expect(reopened.deleteKnock("knock")).rejects.toThrow(/claim/);
      await expect(reopened.createKnock(inbound("bypass"))).rejects.toThrow(KnockConflictError);
      expect(policy).not.toHaveBeenCalled();
      expect(await rawRow()).toMatchObject({
        __haruspexK1ClaimId: claimId,
        __haruspexK1ClaimState: state,
        __haruspexK1ClaimDecision: acceptDecision,
        status: "pending",
        decisions: [],
      });
    },
  );

  it("compares the knock id, token and start state before permitting an effect or finalization", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const claimId = (await store.claimDecision("knock", acceptDecision))!;
    expect(await store.markMayHaveStarted("other", claimId)).toBe(false);
    expect(await store.markMayHaveStarted("knock", "wrong-token")).toBe(false);
    await expect(store.completeDecision("knock", claimId, {})).rejects.toThrow(/may_have_started/);
    const starts = await Promise.all([
      store.markMayHaveStarted("knock", claimId),
      makeStore().markMayHaveStarted("knock", claimId),
    ]);
    expect(starts.sort()).toEqual([false, true]);
    await expect(store.completeDecision("knock", "wrong-token", {})).rejects.toThrow(/claim/);
    const result = { grantedRole: "owner", grantedResourceIds: ["a", "b"] };
    const accepted = await store.completeDecision("knock", claimId, result);
    expect(accepted.processedAt).toBe(acceptDecision.at);
    expect(accepted.processedBy).toBe(acceptDecision.byNodeId);
    expect(accepted.decisions).toEqual([{ ...acceptDecision, grantedRole: "owner" }]);
    expect(accepted.grantedResourceIds).toEqual(["a", "b"]);
    expect(await makeStore().completeDecision("knock", claimId, result)).toEqual(accepted);
    expect((await store.getKnock("knock"))?.decisions).toHaveLength(1);
    await expect(store.completeDecision("knock", claimId, { ...result, grantedRole: "member" }))
      .rejects.toThrow(/mismatch/);
    await expect(store.completeDecision("knock", claimId, { ...result, grantedResourceIds: ["b", "a"] }))
      .rejects.toThrow(/mismatch/);
    await expect(store.completeDecision("knock", claimId, { grantedRole: "owner" }))
      .rejects.toThrow(/mismatch/);
    await store.deleteKnock("knock");
    expect(await store.getKnock("knock")).toBeNull();
  });

  it("preserves callback errors as causes, holds uncertainty and does not replay after reopening", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const cause = new Error("partial grant failed");
    const policy = vi.fn(() => { throw cause; });
    await expect(acceptKnock(store, "knock", policy, "responder")).rejects.toMatchObject({
      message: expect.stringMatching(/effect may have occurred.*decision remains held/),
      cause,
    });
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(await rawRow()).toMatchObject({
      status: "pending", decisions: [], __haruspexK1ClaimState: "may_have_started",
    });
  });

  it("holds the claim and reports uncertainty when finalization actually aborts after policy success", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const policy = vi.fn(() => {
      abortNextWrite();
      return { grantedRole: "member", grantedResourceIds: ["doc"] };
    });
    await expect(acceptKnock(store, "knock", policy, "actor")).rejects.toMatchObject({
      message: expect.stringMatching(/effect may have occurred.*decision remains held/),
      cause: expect.objectContaining({ message: expect.stringMatching(/abort/i) }),
    });
    expect(await rawRow()).toMatchObject({
      status: "pending", decisions: [], __haruspexK1ClaimState: "may_have_started",
    });
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "surfaces ambiguous finalization (committed: %s) and never replays on reopen",
    async (commitFirst) => {
      const store = makeStore();
      await store.createKnock(inbound());
      const complete = store.completeDecision.bind(store);
      const cause = new Error("lost finalization response");
      vi.spyOn(store, "completeDecision").mockImplementation(async (...args) => {
        if (commitFirst) await complete(...args);
        throw cause;
      });
      const policy = vi.fn(() => ({ grantedRole: "member" }));
      await expect(acceptKnock(store, "knock", policy, "responder")).rejects.toMatchObject({
        message: expect.stringMatching(/effect may have occurred.*decision remains held/),
        cause,
      });
      await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
      expect(policy).toHaveBeenCalledTimes(1);
      expect((await makeStore().getKnock("knock"))?.status).toBe(commitFirst ? "accepted" : "pending");
      expect(await rawRow()).toHaveProperty("__haruspexK1ClaimState", "may_have_started");
    },
  );

  it("validates claim and denial decisions and rejects inbound status shortcuts", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    await expect(store.claimDecision("knock", denyDecision)).rejects.toThrow();
    await expect(store.claimDecision("knock", { ...acceptDecision, grantedRole: "owner" })).rejects.toThrow();
    await expect(store.denyDecision("knock", acceptDecision)).rejects.toThrow();
    await expect(store.denyDecision("knock", { ...denyDecision, grantedRole: "owner" })).rejects.toThrow();
    await expect(store.recordDecision("knock", acceptDecision)).rejects.toThrow(/inbound/);
    await expect(store.claimDecision("missing", acceptDecision)).rejects.toThrow(/not found/);
    expect((await store.getKnock("knock"))?.decisions).toEqual([]);
    await store.denyDecision("knock", denyDecision);
    expect(await store.claimDecision("knock", acceptDecision)).toBeNull();
  });

  it("prevents requester data from injecting adapter-private state", async () => {
    const store = makeStore();
    const record = await store.createKnock({
      ...inbound(),
      __haruspexK1Quarantined: true,
      __haruspexK1ClaimId: "forged",
      __haruspexK1ClaimState: "may_have_started",
      metadata: { __haruspexK1Quarantined: true, __haruspexK1ClaimId: "metadata" },
    } as CreateKnockInput);
    expect(await store.listQuarantinedKnocks()).toEqual([]);
    expect(record.metadata).toEqual({
      __haruspexK1Quarantined: true, __haruspexK1ClaimId: "metadata",
    });
    expect(await store.claimDecision("knock", acceptDecision)).not.toBe("forged");
  });

  it.each(["false", "error", "abort"] as const)("never invokes policy when marking start returns %s", async (failure) => {
    const store = makeStore();
    await store.createKnock(inbound());
    if (failure === "abort") {
      const start = store.markMayHaveStarted.bind(store);
      vi.spyOn(store, "markMayHaveStarted").mockImplementation((...args) => {
        abortNextWrite();
        return start(...args);
      });
    } else {
      vi.spyOn(store, "markMayHaveStarted").mockImplementation(async () => {
        if (failure === "error") throw new Error("start commit uncertain");
        return false;
      });
    }
    const policy = vi.fn(() => ({}));
    await expect(acceptKnock(store, "knock", policy, "actor")).rejects.toThrow();
    expect(policy).not.toHaveBeenCalled();
    expect(await rawRow()).toHaveProperty("__haruspexK1ClaimState", "not_started");
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).not.toHaveBeenCalled();
  });
});
