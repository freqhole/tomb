import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../../identity/index.js";
import type { Capabilities } from "../../../protocol/shared.js";
import type { WireAgent } from "../../../version/agent.js";
import { parseVersionPolicy, type VersionPolicy } from "../../../version/policy.js";
import { createVersionGate } from "./gate.js";

const parsed = parseVersionPolicy({
  onUnknown: "deny",
  rules: [{ agent: "skein", min: "1.0.0", deprecated: [{ from: "1.0.0", to: "1.2.0" }] }],
});
if (!parsed.ok) throw new Error(parsed.error);
const policy = parsed.value;
const peer = "peer-a" as PeerKey;
const hello = (agent?: WireAgent) => ({ agent }) as Capabilities;
const skein = (version: string): WireAgent => ({ name: "skein", version });

function gate(versionPolicy: VersionPolicy = policy) {
  let changes = 0;
  const versions = createVersionGate({ agent: skein("1.3.0"), versionPolicy }, () => ({}), () => { changes += 1; });
  return { versions, changes: () => changes };
}

describe("version gate", () => {
  it("allows a peer before its first hello and a current release", () => {
    const { versions } = gate();
    expect(versions.refusal(peer)).toBeUndefined();
    versions.observe(peer, hello(skein("1.3.0")));
    expect(versions.refusal(peer)).toBeUndefined();
    expect(versions.notices()).toEqual({});
  });

  it("lets a deprecated release through with a notice", () => {
    const { versions } = gate();
    versions.observe(peer, hello(skein("1.1.0")));
    expect(versions.refusal(peer)).toBeUndefined();
    expect(versions.notices()).toEqual({ [peer]: { kind: "deprecated" } });
  });

  it("refuses a retired release with an update-required notice", () => {
    const { versions } = gate();
    versions.observe(peer, hello(skein("0.9.0")));
    expect(versions.refusal(peer)).toMatchObject({ kind: "update-required", min: "1.0.0" });
    expect(versions.notices()).toEqual({ [peer]: { kind: "update-required", min: "1.0.0" } });
  });

  it("follows onUnknown for a peer that reports no release", () => {
    const deny = gate();
    deny.versions.observe(peer, hello());
    expect(deny.versions.refusal(peer)).toEqual({ kind: "unknown", action: "deny" });
    expect(deny.versions.notices()).toEqual({});
    const allow = gate({ ...policy, onUnknown: "allow" });
    allow.versions.observe(peer, hello());
    expect(allow.versions.refusal(peer)).toBeUndefined();
  });

  it("judges nothing without a policy", () => {
    const versions = createVersionGate({ agent: skein("1.3.0") }, () => ({}));
    versions.observe(peer, hello(skein("0.1.0")));
    expect(versions.refusal(peer)).toBeUndefined();
    expect(versions.notices()).toEqual({});
  });

  it("reports a change only when the verdict changes, and the last hello wins", () => {
    const { versions, changes } = gate();
    versions.observe(peer, hello(skein("0.9.0")));
    versions.observe(peer, hello(skein("0.9.1")));
    expect(changes()).toBe(1);
    versions.observe(peer, hello(skein("1.3.0")));
    expect(changes()).toBe(2);
    expect(versions.refusal(peer)).toBeUndefined();
  });

  it("reports no agent in its hello when the app's own agent is malformed", () => {
    expect(createVersionGate({ agent: skein("one") }, () => ({})).agent).toBeUndefined();
    expect(createVersionGate({ agent: skein("1.3.0") }, () => ({})).agent).toEqual(skein("1.3.0"));
  });
});
