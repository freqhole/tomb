// the optional parts of a scenario that describe peers beyond the friend flows: the release a peer
// reports, the features it offers, and whether it speaks the previous wire form. ts runner only.

import { z } from "zod";

import { versionNotice } from "../../panel/view-models/version-notice.js";
import { negotiate } from "../../protocol/features.js";
import type { Stream, Transport } from "../../transport/ports.js";
import { parseAgent } from "../../version/agent.js";
import { evaluatePeer, parseVersionPolicy } from "../../version/policy.js";
import type { CastName, Scenario } from "./types.js";

const peerSetupSchema = z.strictObject({
  agent: z.strictObject({ name: z.string(), version: z.string() }).optional(),
  features: z.record(z.string(), z.number().int().positive()).optional(),
  /** the peer's outgoing messages carry none of the optional fields added after its release. */
  previous: z.boolean().optional(),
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** what an older release would have sent: the same message without the fields added since. */
function asPreviousRelease(frame: Uint8Array): Uint8Array {
  const message = JSON.parse(decoder.decode(frame)) as Record<string, unknown>;
  const fields = NEW_FIELDS[String(message.type)];
  if (fields === undefined) return frame;
  for (const field of fields) delete message[field];
  return encoder.encode(JSON.stringify(message));
}

function previousTransport(transport: Transport): Transport {
  const wrap = (stream: Stream): Stream => ({
    send: (frame) => stream.send(asPreviousRelease(frame)),
    frames: () => stream.frames(),
    close: () => stream.close(),
  });
  return {
    self: transport.self,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, wrap(stream))),
    dial: async (to) => {
      const result = await transport.dial(to);
      return result.ok ? { ok: true, stream: wrap(result.stream) } : result;
    },
  };
}

/** the transport wrapper for `buildWorld`: peers marked `previous` speak the older wire form. */
export function previousPeers(scenario: DeclaredScenario): (transport: Transport, name: CastName) => Transport {
  return (transport, name) => scenario.peers?.[name]?.previous === true ? previousTransport(transport) : transport;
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
