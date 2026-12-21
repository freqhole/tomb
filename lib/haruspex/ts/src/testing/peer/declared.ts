// the optional parts of a scenario that describe peers beyond the friend flows: the release a peer
// reports, the features it offers, whether it speaks the previous wire form, and what its friend
// messages get wrong. ts runner only.

import { z } from "zod";

import type { PeerKey } from "../../identity/index.js";
import { versionNotice } from "../../panel/view-models/version-notice.js";
import { signed } from "../../peer/core/proof.js";
import { decodeMessageTolerant, encodeMessage } from "../../protocol/codec.js";
import { negotiate } from "../../protocol/features.js";
import type { CoreMessage } from "../../protocol/messages.js";
import type { Stream, Transport } from "../../transport/ports.js";
import { parseAgent } from "../../version/agent.js";
import { evaluatePeer, parseVersionPolicy } from "../../version/policy.js";
import { castSigner } from "./cast.js";
import type { CastName, Scenario } from "./types.js";

const peerSetupSchema = z.strictObject({
  agent: z.strictObject({ name: z.string(), version: z.string() }).optional(),
  features: z.record(z.string(), z.number().int().positive()).optional(),
  /** the peer's outgoing messages carry none of the optional fields added after its release. */
  previous: z.boolean().optional(),
  /** the peer's friend messages go out without a signature, or with the request deadline changed after signing. */
  sends: z.enum(["unsigned", "tampered-deadline"]).optional(),
  /** the version notice other peers should see for this peer, partial-matched. */
  notice: z.record(z.string(), z.unknown()).optional(),
}).refine((setup) => setup.agent === undefined || parseAgent(setup.agent) !== undefined, {
  message: "agent must be a name of up to 64 bytes and a strict semver",
});

export type PeerSetup = z.infer<typeof peerSetupSchema>;

export function declaredPeersSchema(names: z.ZodType<CastName>) {
  return z.partialRecord(names, peerSetupSchema);
}

export const versionPolicySchema = z.unknown().superRefine((value, context) => {
  const parsed = parseVersionPolicy(value);
  if (!parsed.ok) context.addIssue({ code: "custom", message: parsed.error });
});

/** a scenario with the optional peer descriptions; every plain scenario is one. */
export interface DeclaredScenario extends Scenario {
  readonly peers?: Readonly<Partial<Record<CastName, PeerSetup>>>;
  readonly policy?: unknown;
}

const NEW_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "friend-request": ["sentAt", "expiresAt"],
  "friend-accept": ["resolvedAt", "requestDeadline"],
  "friend-reject": ["resolvedAt", "requestDeadline"],
};

const DAY_MS = 86_400_000;

type Rewrite = (message: CoreMessage, to: PeerKey) => CoreMessage | Promise<CoreMessage>;

/** what an older release would have sent: the same message without the fields added since, signed as sent. */
function asPreviousRelease(name: CastName): Rewrite {
  return (message, to) => {
    const fields = NEW_FIELDS[message.type];
    if (fields === undefined) return message;
    const stripped: Record<string, unknown> = { ...message };
    for (const field of fields) delete stripped[field];
    // a receiver reads a missing resolvedAt as its own clock, which matches the sender's only
    // while the frame arrives in the tick it was sent; loopback scenarios deliver that way.
    const now = "resolvedAt" in message ? message.resolvedAt ?? 0 : 0;
    return signed(castSigner(name), to, stripped as CoreMessage, now);
  };
}

const unsigned: Rewrite = (message) => {
  if (!("signature" in message)) return message;
  const copy = { ...message };
  delete copy.signature;
  return copy;
};

const tamperedDeadline: Rewrite = (message) =>
  message.type === "friend-request" && message.expiresAt !== undefined
    ? { ...message, expiresAt: message.expiresAt + DAY_MS }
    : message;

function rewriting(transport: Transport, rewrite: Rewrite): Transport {
  const wrap = (peer: PeerKey, stream: Stream): Stream => ({
    send: async (frame) => {
      const decoded = decodeMessageTolerant(frame);
      if (decoded.kind !== "message" || decoded.message.kind !== "core") return stream.send(frame);
      const message = await rewrite(decoded.message.message, peer);
      return stream.send(encodeMessage({ kind: "core", message }));
    },
    frames: () => stream.frames(),
    close: () => stream.close(),
  });
  return {
    self: transport.self,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, wrap(from, stream))),
    dial: async (to) => {
      const result = await transport.dial(to);
      return result.ok ? { ok: true, stream: wrap(to, result.stream) } : result;
    },
  };
}

/** the transport wrapper for `buildWorld`: peers marked `previous` speak the older wire form, and `sends` alters friend messages. */
export function previousPeers(scenario: DeclaredScenario): (transport: Transport, name: CastName) => Transport {
  return (transport, name) => {
    const setup = scenario.peers?.[name];
    if (setup?.previous === true) transport = rewriting(transport, asPreviousRelease(name));
    if (setup?.sends === "unsigned") transport = rewriting(transport, unsigned);
    if (setup?.sends === "tampered-deadline") transport = rewriting(transport, tamperedDeadline);
    return transport;
  };
}

/** throws when a peer's version notice under the scenario's policy is not the one it declares. */
export function expectDeclaredNotices(scenario: DeclaredScenario): void {
  const declared = Object.entries(scenario.peers ?? {}).filter(([, setup]) => setup?.notice !== undefined);
  if (declared.length === 0) return;
  const policy = parseVersionPolicy(scenario.policy);
  if (!policy.ok) throw new Error(`scenario "${scenario.name}" declares a notice without a valid policy: ${policy.error}`);
  for (const [name, setup] of declared) {
    const features = setup?.features ?? {};
    const notice = versionNotice(evaluatePeer(parseAgent(setup?.agent), negotiate(features, features), policy.value));
    for (const [key, expected] of Object.entries(setup?.notice ?? {})) {
      const actual = (notice as unknown as Record<string, unknown>)[key];
      if (actual !== expected) {
        throw new Error(`scenario "${scenario.name}": the notice for ${name} has ${key} ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
      }
    }
  }
}
