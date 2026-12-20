import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkPendingKnocks } from "./pending-checker.js";
import { sendKnock } from "./requester.js";
import { createIdbKnockStore } from "./store.js";
import type { KnockScope, KnockStore, KnockTransport } from "./types.js";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
});

function makeStore(): KnockStore {
  return createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
}

const ACCEPTED_PEER = "ab".repeat(32);
const DENIED_PEER = "cd".repeat(32);
const STILL_PENDING_PEER = "ef".repeat(32);
const UNREACHABLE_PEER = "12".repeat(32);
const browseScope: KnockScope = { kind: "browse" };

describe("checkPendingKnocks", () => {
  it("notifies only after a poll resolves the request, once, with no automatic retry", async () => {
    const store = makeStore();
    const initialTransport: KnockTransport = {
      sendKnock: vi.fn(async (_nodeId, request) => ({
        knockId: request.knockId,
        ackerNodeId: "relay",
      })),
      checkKnockStatus: vi.fn(),
    };
    const sent = await sendKnock(store, initialTransport, ACCEPTED_PEER, {
      knockId: "polled-knock",
      scope: browseScope,
    });
    const checkKnockStatus = vi.fn()
      .mockResolvedValueOnce({ knockId: sent.record.id, status: "pending" as const })
      .mockResolvedValueOnce({ knockId: sent.record.id, status: "accepted" as const });
    const transport: KnockTransport = { sendKnock: vi.fn(), checkKnockStatus };
    const onAccepted = vi.fn();

    await checkPendingKnocks({ store, transport, onAccepted });
    expect(checkKnockStatus).toHaveBeenCalledTimes(1);
    expect(onAccepted).not.toHaveBeenCalled();

    await checkPendingKnocks({ store, transport, onAccepted });
    expect(checkKnockStatus).toHaveBeenCalledTimes(2);
    expect(onAccepted).toHaveBeenCalledTimes(1);

    await checkPendingKnocks({ store, transport, onAccepted });
    expect(checkKnockStatus).toHaveBeenCalledTimes(2);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  it("fires onAccepted for newly-accepted knocks and leaves others alone", async () => {
    const store = makeStore();
    const sendTransport: KnockTransport = {
      sendKnock: vi.fn(async (_nodeId, request) => ({
        knockId: request.knockId,
        ackerNodeId: "responder",
      })),
      checkKnockStatus: vi.fn(),
    };
    await sendKnock(store, sendTransport, ACCEPTED_PEER, {
      knockId: "accepted-knock",
      scope: browseScope,
    });
    await sendKnock(store, sendTransport, DENIED_PEER, {
      knockId: "denied-knock",
      scope: browseScope,
    });
    await sendKnock(store, sendTransport, STILL_PENDING_PEER, {
      knockId: "pending-knock",
      scope: browseScope,
    });
    await sendKnock(store, sendTransport, UNREACHABLE_PEER, {
      knockId: "unreachable-knock",
      scope: browseScope,
    });

    const checkTransport: KnockTransport = {
      sendKnock: vi.fn(),
      checkKnockStatus: vi.fn().mockImplementation((nodeId: string, request) => {
        if (nodeId === ACCEPTED_PEER) {
          return Promise.resolve({ knockId: request.knockId, status: "accepted" });
        }
        if (nodeId === DENIED_PEER) {
          return Promise.resolve({ knockId: request.knockId, status: "declined" });
        }
        if (nodeId === STILL_PENDING_PEER) {
          return Promise.resolve({ knockId: request.knockId, status: "pending" });
        }
        return Promise.reject(new Error("peer unreachable"));
      }),
    };

    const onAccepted = vi.fn();
    const onDenied = vi.fn();

    await checkPendingKnocks({ store, transport: checkTransport, onAccepted, onDenied });

    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onAccepted.mock.calls[0][0].nodeId).toBe(ACCEPTED_PEER);
    expect(onDenied).toHaveBeenCalledTimes(1);
    expect(onDenied.mock.calls[0][0].nodeId).toBe(DENIED_PEER);

    const remainingPending = (await store.listPending()).map((r) => r.nodeId).sort();
    expect(remainingPending.sort()).toEqual([STILL_PENDING_PEER, UNREACHABLE_PEER].sort());
  });

  it("ignores inbound pending knocks - only sweeps outbound ones", async () => {
    const store = makeStore();
    await store.createKnock({
      nodeId: ACCEPTED_PEER,
      direction: "inbound",
      scope: browseScope,
    });

    const transport: KnockTransport = {
      sendKnock: vi.fn(),
      checkKnockStatus: vi.fn().mockResolvedValue({ status: "accepted" }),
    };
    const onAccepted = vi.fn();

    await checkPendingKnocks({ store, transport, onAccepted });

    expect(onAccepted).not.toHaveBeenCalled();
    expect(transport.checkKnockStatus).not.toHaveBeenCalled();
  });

  it("does nothing when there are no pending knocks", async () => {
    const store = makeStore();
    const transport: KnockTransport = {
      sendKnock: vi.fn(),
      checkKnockStatus: vi.fn(),
    };
    const onAccepted = vi.fn();

    await checkPendingKnocks({ store, transport, onAccepted });

    expect(onAccepted).not.toHaveBeenCalled();
  });

  it("works without an onDenied callback", async () => {
    const store = makeStore();
    const sendTransport: KnockTransport = {
      sendKnock: vi.fn(async (_nodeId, request) => ({
        knockId: request.knockId,
        ackerNodeId: "responder",
      })),
      checkKnockStatus: vi.fn(),
    };
    await sendKnock(store, sendTransport, DENIED_PEER, {
      knockId: "denied-knock",
      scope: browseScope,
    });

    const transport: KnockTransport = {
      sendKnock: vi.fn(),
      checkKnockStatus: vi.fn(async (_nodeId, request) => ({
        knockId: request.knockId,
        status: "declined" as const,
      })),
    };
    const onAccepted = vi.fn();

    await expect(checkPendingKnocks({ store, transport, onAccepted })).resolves.toBeUndefined();
    expect(onAccepted).not.toHaveBeenCalled();
  });
});
