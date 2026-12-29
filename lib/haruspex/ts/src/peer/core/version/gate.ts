// the release this peer reports and what it thinks of the releases others report. each hello or
// hello-ok a peer exchanges is judged with the app's policy and the verdict is kept per peer until
// the next one. the agent is self-reported: a verdict is for user experience, never authorization.

import type { PeerKey } from "../../../identity/index.js";
import { versionNotice, type VersionNoticeViewModel } from "../../../panel/view-models/version-notice.js";
import { negotiate, type FeatureMap } from "../../../protocol/features.js";
import type { Capabilities } from "../../../protocol/schema.js";
import { agentToWire, parseAgent, type WireAgent } from "../../../version/agent.js";
import { evaluatePeer, type Verdict, type VersionPolicy } from "../../../version/policy.js";

export interface VersionOptions {
  /** the app this peer runs: hello and hello-ok report it and the device activity entry keeps it. */
  readonly agent?: WireAgent;
  /**
   * how this app judges the release a peer reports. `update-required` (and `unknown` when
   * `onUnknown` is deny) refuses what that peer sends; `deprecated` lets it through with a notice.
   * without a policy every peer is allowed and no notice is shown.
   */
  readonly versionPolicy?: VersionPolicy;
}

export function createVersionGate({ agent, versionPolicy }: VersionOptions, features: () => FeatureMap,
  changed?: (peer: PeerKey, verdict: Verdict) => void) {
  const own = parseAgent(agent);
  const verdicts = new Map<PeerKey, Verdict>();
  const observed = new Set<PeerKey>();
  return {
    /** the canonical agent for a hello; undefined when the app reports none or a malformed one. */
    agent: own && agentToWire(own),
    /** whether an outgoing core message needs a first version exchange with `peer`. */
    needsObservation(peer: PeerKey): boolean {
      return !observed.has(peer);
    },
    /** judges a peer from the capabilities of its hello or hello-ok. */
    observe(peer: PeerKey, { agent, features: remote }: Capabilities): void {
      observed.add(peer);
      if (versionPolicy === undefined) return;
      const verdict = evaluatePeer(parseAgent(agent), negotiate(features(), remote), versionPolicy);
      if (JSON.stringify(verdicts.get(peer)) === JSON.stringify(verdict)) return;
      verdicts.set(peer, verdict);
      changed?.(peer, verdict);
    },
    /** the verdict that refuses what `peer` sends; undefined while its traffic may pass or before its first hello. */
    refusal(peer: PeerKey): Extract<Verdict, { kind: "update-required" | "unknown" }> | undefined {
      const verdict = verdicts.get(peer);
      return verdict?.kind === "update-required" || (verdict?.kind === "unknown" && verdict.action === "deny")
        ? verdict : undefined;
    },
    /** the notice for every peer whose release needs one, by peer key. */
    notices(): Readonly<Record<string, VersionNoticeViewModel>> {
      const notices = [...verdicts].map(([peer, verdict]) => [peer, versionNotice(verdict)] as const);
      return Object.fromEntries(notices.filter(([, notice]) => notice.kind !== "ok"));
    },
  };
}
