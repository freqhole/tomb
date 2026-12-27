import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import type { OpaqueSocialRecord, SocialSnapshot } from "./contracts.js";
import { createMemorySocialStore } from "../store/memory.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import { socialOwnerKey, type SocialOwner } from "./owner.js";
import { RecordIdSchema, UnixMillisSchema } from "./primitives.js";

const ownerParity = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/owner-parity.json", import.meta.url),
  "utf8",
)) as {
  cases: {
    name: string;
    account_id: string;
    valid: boolean;
    partition_key?: string;
  }[];
};

describe("social owner partition keys", () => {
  it.each(ownerParity.cases)("matches shared UUID owner case: $name", ({
    account_id: accountId,
    valid,
    partition_key: partitionKey,
  }) => {
    if (!valid) {
      expect(() => socialOwnerKey({ kind: "account", accountId })).toThrow();
      return;
    }
    expect(socialOwnerKey({ kind: "account", accountId })).toBe(partitionKey);
  });

  it("preserves existing peer-key partitions byte-for-byte", () => {
    const peer = `ed25519-v1:${"ab".repeat(32)}`;
    expect(socialOwnerKey({ kind: "peer", peer: peer as PeerKey })).toBe(peer);
    expect(socialOwnerKey({ kind: "peer", peer: ` ${"AB".repeat(32)} ` })).toBe(peer);
  });

  it("keeps account ownership stable across peer-key rotation", () => {
    const owner: SocialOwner = {
      kind: "account",
      accountId: "e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4",
    };
    const oldPeer = `ed25519-v1:${"ab".repeat(32)}`;
    const newPeer = `ed25519-v1:${"cd".repeat(32)}`;

    expect(socialOwnerKey(owner)).toBe("account:v1:e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4");
    expect(socialOwnerKey(owner)).toBe(socialOwnerKey(owner));
    expect(socialOwnerKey({ kind: "peer", peer: oldPeer as PeerKey }))
      .not.toBe(socialOwnerKey({ kind: "peer", peer: newPeer as PeerKey }));
    expect(socialOwnerKey(owner)).not.toBe(socialOwnerKey({ kind: "peer", peer: oldPeer as PeerKey }));
  });

  it("domain-separates application identities without ambiguous separators", () => {
    expect(socialOwnerKey({
      kind: "app",
      namespace: "one:two",
      stableId: "alice",
    })).not.toBe(socialOwnerKey({
      kind: "app",
      namespace: "one",
      stableId: "two:alice",
    }));
  });

  it("canonicalizes UUIDs and rejects malformed Unicode owner identifiers", () => {
    expect(socialOwnerKey({
      kind: "account",
      accountId: "E10B3E4C-9E2D-49A2-8AB3-8783C60C25B4",
    })).toBe("account:v1:e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4");
    expect(() => socialOwnerKey({ kind: "app", namespace: "\ud800", stableId: "one" })).toThrow();
    expect(() => socialOwnerKey({ kind: "app", namespace: "app", stableId: "\ud801" })).toThrow();
  });

  it("rejects malformed peer and empty application identities", () => {
    expect(() => socialOwnerKey({ kind: "peer", peer: "transport-label" as never })).toThrow();
    expect(() => socialOwnerKey({ kind: "app", namespace: "app", stableId: "" })).toThrow();
  });

  it("keeps memory-store data under the account owner after peer rotation", async () => {
    const oldPeer = `ed25519-v1:${"ab".repeat(32)}` as PeerKey;
    const newPeer = `ed25519-v1:${"cd".repeat(32)}` as PeerKey;
    const owner: SocialOwner = {
      kind: "account",
      accountId: "e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4",
    };
    const initial: SocialSnapshot = {
      localPeer: oldPeer,
      policy: defaultSocialPolicy(),
      edges: [],
      pendingRequests: [],
      outboundRequests: [],
      relayedRequests: [],
      relayedOutcomes: [],
      rateWindows: [],
      relayItems: [],
      appGrants: [],
      groupMemberships: null,
    };
    const item: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("rotation-item"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received" },
    };
    const limits = { maxBytes: 1024, maxDepth: 8 };
    const store = createMemorySocialStore(initial, undefined, owner);
    const write = await store.begin();
    await write.compareExchangeOpaque("inbox_item", item.id, null, item, limits);
    await write.commit();

    const rotated = await store.begin();
    const loaded = await rotated.load({
      localPeer: newPeer,
      peers: [],
      recordKinds: [],
      groupIds: [],
    });
    expect(loaded.localPeer).toBe(newPeer);
    expect(await rotated.loadOpaque("inbox_item", item.id, limits)).toEqual(item);
    await rotated.rollback();
  });
});
