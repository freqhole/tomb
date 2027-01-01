import { expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { SocialDeltaSchema, SocialSnapshotSchema, type SocialScope } from "../core/contracts.js";
import { createMemorySocialStore } from "../store/memory.js";
import {
  defaultPolicyBounds, defaultSocialPolicy, effectivePolicy, socialPolicyBodyFromWire,
} from "../policy/validate.js";
import { ProfileRules } from "./profile.js";

it("refreshes persisted profile limits and preserves the app's lower limit", async () => {
  const peer = `ed25519-v1:${"a".repeat(64)}` as PeerKey;
  const scope: SocialScope = { localPeer: peer, peers: [], recordKinds: [], groupIds: [] };
  const policy = {
    ...defaultSocialPolicy(),
    ext: { calendar: { v: 1, profile_rules: { display_name_max_chars: 4 } } },
  };
  const store = createMemorySocialStore(SocialSnapshotSchema.parse({
    localPeer: peer,
    policy,
    edges: [], pendingRequests: [], outboundRequests: [], relayedRequests: [],
    relayedOutcomes: [], rateWindows: [], relayItems: [], appGrants: [],
    groupMemberships: null,
  }));
  const registry = createExtRegistry();
  registry.register({
    namespace: "calendar", owner: "calendar", version: 1,
    carriageKinds: ["social.policy"], maxBytes: 256,
    validateV1(value) {
      if (typeof value !== "object" || value === null ||
          Object.keys(value).length !== 2 || !("profile_rules" in value)) return false;
      try {
        socialPolicyBodyFromWire({ profile_rules: value.profile_rules });
        return true;
      } catch {
        return false;
      }
    },
  });
  const readRules = async () => {
    const tx = await store.begin();
    try {
      const current = await tx.load(scope);
      registry.validate("social.policy", current.policy.ext, DEFAULT_RECORD_LIMITS);
      const config = current.policy.ext.calendar;
      if (typeof config !== "object" || config === null ||
          !("v" in config) || config.v !== 1 || !("profile_rules" in config)) {
        throw new Error("invalid app profile rules");
      }
      const appRules = ProfileRules.fromLimits(
        socialPolicyBodyFromWire({ profile_rules: config.profile_rules }).profileRules,
      );
      const effective = effectivePolicy(current.policy, {
        ...defaultPolicyBounds(), profileRules: { ...appRules },
      });
      if (!effective.ok) throw new Error("invalid stored policy");
      return ProfileRules.fromLimits(effective.value.profileRules);
    } finally {
      await tx.rollback();
    }
  };
  const update = async (limit: number, rev: number, appLimit = 4, storedAppLimit = 64) => {
    const tx = await store.begin();
    await tx.apply(SocialDeltaSchema.parse({
      operations: [{
        op: "upsert",
        record: {
          kind: "social_policy",
          record: {
            ...policy, rev,
            profileRules: { ...policy.profileRules, displayNameMaxChars: limit },
            appBounds: {
              ...policy.appBounds,
              profileRules: { ...policy.appBounds.profileRules, displayNameMaxChars: storedAppLimit },
            },
            ext: { calendar: { v: 1, profile_rules: { display_name_max_chars: appLimit } } },
          },
        },
      }],
      claim: null, rateWindows: [], policyTrace: [],
    }));
    await tx.commit();
  };

  expect((await readRules()).validateDisplayName("Alice").ok).toBe(false);
  expect((await readRules()).validateDisplayName("Amy").ok).toBe(true);
  await update(2, 2);
  expect((await readRules()).validateDisplayName("Amy").ok).toBe(false);
  expect((await readRules()).validateDisplayName("Al").ok).toBe(true);
  await update(6, 3);
  expect((await readRules()).validateDisplayName("Amy").ok).toBe(true);
  expect((await readRules()).validateDisplayName("Alice").ok).toBe(false);
  await update(6, 4, 2);
  expect((await readRules()).validateDisplayName("Amy").ok).toBe(false);
  expect((await readRules()).validateDisplayName("Al").ok).toBe(true);
  await update(6, 5, 4, 2);
  expect((await readRules()).validateDisplayName("Amy").ok).toBe(false);
  expect((await readRules()).validateDisplayName("Al").ok).toBe(true);
  await update(6, 6, 65);
  await expect(readRules()).rejects.toThrow();
});
