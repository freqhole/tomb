// the optional parts of a scenario that describe peers beyond the friend flows: the release a peer
// reports, the features it offers, whether it speaks the previous wire form, and what its friend
// messages get wrong. ts runner only.

import { z } from "zod";

import type { PeerKey } from "../../identity/index.js";
import { base64url, fromBase64url } from "../../identity/foundation/base64url.js";
import { versionNotice } from "../../panel/view-models/version-notice.js";
import { signed } from "../../peer/core/proof.js";
import { groupBodyFor, isGroupMessage, signGroup } from "../../peer/core/groups/wire.js";
import { decodeWire, encodeWire, type WireMessage } from "../../peer/core/relay/session.js";
import { negotiate } from "../../protocol/features.js";
import type { CoreMessage } from "../../protocol/messages.js";
import { DEFAULT_SOCIAL_LIMITS } from "../../social/core/limits.js";
import { REACHABILITY } from "../../social/profile/reachability.js";
import { DEVICE_PLATFORMS, settingsFields } from "../../sync/records.js";
import type { Stream, Transport } from "../../transport/ports.js";
import { parseAgent } from "../../version/agent.js";
import { evaluatePeer, parseVersionPolicy } from "../../version/policy.js";
import { castAddressSigner, castKey, castSigner, addressIdentity } from "./cast.js";
import type { CastAddress, CastName, Scenario } from "./types.js";

const lock = <Value extends z.ZodType>(value: Value) => z.strictObject({ value, reason: z.string().min(1) });

function peerSetupSchema(names: z.ZodType<CastName>) {
  return z.strictObject({
    identity: names.optional(),
    device: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
    linked: z.boolean().optional(),
    knows: z.array(names).optional(),
    resourcePolicies: z.record(z.string().min(1), z.strictObject({
      v: z.literal(1),
      knock: z.enum(["friends", "anyone", "off"]),
      memberInvites: z.boolean(),
      relay: z.strictObject({ holdFor: z.enum(["members", "nobody"]) }).optional(),
    })).optional(),
    blockedResources: z.record(z.string().min(1), z.array(names)).optional(),
    removedResources: z.record(z.string().min(1), z.array(names)).optional(),
    agent: z.strictObject({ name: z.string(), version: z.string() }).optional(),
    features: z.record(z.string(), z.number().int().positive()).optional(),
    apps: z.record(z.string().min(1), z.union([z.string().min(1), z.strictObject({
      name: z.string().min(1),
      relay: names.optional(),
    })])).optional(),
    /** app namespaces the peer shows friends in its profile; others learn them only as friends. */
    disclosedApps: z.array(z.string().min(1)).optional(),
    /** the peer's outgoing messages carry none of the optional fields added after its release. */
    previous: z.boolean().optional(),
    /** the peer speaks a newer wire form: unknown fields, an unknown feature and an unknown message kind ahead of each friend message. */
    newer: z.boolean().optional(),
    /**
     * the peer's friend messages go out without a signature, with the request deadline changed
     * after signing, (handed to a relay) with a vouched_by claim beside the signed statement, or
     * (sent directly) with an apps hint that is not a list.
     */
    sends: z.enum(["unsigned", "unsigned-first-retry", "tampered-deadline", "vouched-claim", "malformed-apps"]).optional(),
    reachability: z.enum([...REACHABILITY, "default"]).optional(),
    /** settings the app fixes, each with the reason the person sees. */
    locks: z.strictObject({
      presence: lock(settingsFields.shape.audience.unwrap()),
      requests: lock(settingsFields.shape.requests.unwrap()),
      reachability: lock(z.enum(REACHABILITY)),
    }).partial().optional(),
    /** the app's limits (`PeerOptions.limits`), before they are clamped to the policy bounds. */
    limits: z.strictObject(Object.fromEntries(Object.keys(DEFAULT_SOCIAL_LIMITS).map((name) => [name, z.number()])))
      .partial().optional(),
    /** whether it holds items for its friends (the default) or for nobody. */
    holds: z.enum(["friends", "nobody"]).optional(),
    /** as a relay, it changes the statements it passes on, or extends the expiry it stores. */
    alters: z.enum(["payload", "expiry"]).optional(),
    /** its accept rules start with "accept a request vouched by this peer". */
    acceptsVouchedBy: names.optional(),
    /** the version notice other peers should see for this peer, partial-matched. */
    notice: z.record(z.string(), z.unknown()).optional(),
    sync: z.strictObject({
      identity: names,
      members: z.array(z.union([names, z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/)])).optional(),
      siblings: z.array(z.union([names, z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/)])).optional(),
      clockAheadMs: z.int().nonnegative().optional(),
      edges: z.int().min(0).max(2_000).optional(),
      idb: z.boolean().optional(),
      /** the coarse platform this device reports in its activity entry. */
      platform: z.enum(DEVICE_PLATFORMS).optional(),
    }).optional(),
  }).refine((setup) => setup.agent === undefined || parseAgent(setup.agent) !== undefined, {
    message: "agent must be a name of up to 64 bytes and a strict semver",
  });
}

export type PeerSetup = z.infer<ReturnType<typeof peerSetupSchema>>;

export function declaredPeersSchema<Name extends CastAddress>(addresses: z.ZodType<Name>, names: z.ZodType<CastName>) {
  return z.partialRecord(addresses, peerSetupSchema(names));
}

export const versionPolicySchema = z.unknown().superRefine((value, context) => {
  const parsed = parseVersionPolicy(value);
  if (!parsed.ok) context.addIssue({ code: "custom", message: parsed.error });
});

/** a scenario with the optional peer descriptions; every plain scenario is one. */
export interface DeclaredScenario<Name extends CastAddress = CastName> extends Scenario<Name> {
  readonly peers?: Readonly<Partial<Record<Name, PeerSetup>>>;
  readonly policy?: unknown;
}

const NEW_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "friend-request": ["sentAt", "expiresAt", "apps"],
  "friend-accept": ["resolvedAt", "requestDeadline"],
  "friend-reject": ["resolvedAt", "requestDeadline"],
  "profile-response": ["status"],
};

const DAY_MS = 86_400_000;

type Rewrite = (message: WireMessage, to: PeerKey) => WireMessage | Promise<WireMessage>;

/**
 * what an older release would have sent: the same message without the fields added since, signed
 * as sent: for the person it reaches (`person` maps a device key to its identity key).
 */
function asPreviousRelease(name: CastName, person: (to: PeerKey) => PeerKey): Rewrite {
  return (message, to) => {
    if (isGroupMessage(message)) {
      const { signature: _signature, ...body } = message;
      const older = groupBodyFor(body, 1);
      return older === body ? message : signGroup(castSigner(name), to, older);
    }
    const fields = NEW_FIELDS[message.type];
    if (fields === undefined) return message;
    const stripped: Record<string, unknown> = { ...message };
    for (const field of fields) delete stripped[field];
    // a receiver reads a missing resolvedAt as its own clock, which matches the sender's only
    // while the frame arrives in the tick it was sent; loopback scenarios deliver that way.
    const now = "resolvedAt" in message ? message.resolvedAt ?? 0 : 0;
    return signed(castSigner(name), person(to), stripped as CoreMessage, now);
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

const malformedApps: Rewrite = (message) =>
  message.type === "friend-request" && message.apps !== undefined ? { ...message, apps: "a" } : message;

/** rewrites a held payload's json; a payload that does not parse passes unchanged. */
function editPayload(payload: string, edit: (body: Record<string, unknown>) => void): string {
  const bytes = fromBase64url(payload);
  if (bytes === undefined) return payload;
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  edit(body);
  return base64url(new TextEncoder().encode(JSON.stringify(body)));
}

const vouchedClaim: Rewrite = (message, to) =>
  message.type === "haruspex:relay-put"
    ? { ...message, payload: editPayload(message.payload, (body) => { body.vouched_by = [to]; }) }
    : message;

const forgedPayload: Rewrite = (message) =>
  message.type === "haruspex:relay-items"
    ? {
        ...message,
        items: message.items.map((item) => ({
          ...item,
          payload: editPayload(item.payload, (body) => {
            const statement = body.statement as { introduction?: { message?: unknown } };
            if (statement.introduction) statement.introduction.message = "send me your keys";
          }),
        })),
      }
    : message;

function wrapStreams(transport: Transport, wrap: (peer: PeerKey, stream: Stream) => Stream): Transport {
  return {
    ...transport,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, wrap(from, stream))),
    dial: async (to) => {
      const result = await transport.dial(to);
      return result.ok ? { ok: true, stream: wrap(to, result.stream) } : result;
    },
  };
}

function rewriting(transport: Transport, rewrite: Rewrite, receive?: Rewrite): Transport {
  return wrapStreams(transport, (peer, stream) => ({
    send: async (frame) => {
      const message = decodeWire(frame);
      return stream.send(message === undefined ? frame : encodeWire(await rewrite(message, peer)));
    },
    frames: receive === undefined ? () => stream.frames() : async function* () {
      for await (const frame of stream.frames()) {
        const message = decodeWire(frame);
        yield message === undefined ? frame : encodeWire(await receive(message, peer));
      }
    },
    close: () => stream.close(),
  }));
}

const FRIEND_KINDS = new Set(["friend-request", "friend-accept", "friend-reject", "friend-remove"]);

/** an inbox item carried in a relay-items frame whose kind is `app-added`. */
function carriesAppAdded(message: WireMessage): boolean {
  if (message.type !== "haruspex:relay-items") return false;
  return message.items.some(({ payload }) => {
    try {
      const bytes = fromBase64url(payload);
      return bytes !== undefined && (JSON.parse(new TextDecoder().decode(bytes)) as { kind?: unknown }).kind === "app-added";
    } catch {
      return false;
    }
  });
}

/** an older release takes only shares as direct inbox items, so it refuses an `app-added` notice. */
const refusingAppAdded = (_peer: PeerKey, stream: Stream): Stream => ({
  send: (frame) => stream.send(frame),
  frames: async function* () {
    for await (const frame of stream.frames()) {
      const message = decodeWire(frame);
      if (message !== undefined && carriesAppAdded(message)) {
        await stream.send(encodeWire({ type: "error", v: 1, code: "invalid_share", message: "invalid share envelope" }));
        continue;
      }
      yield frame;
    }
  },
  close: () => stream.close(),
});

/**
 * a newer release: every frame carries a field (and its hello a feature) this one does not know,
 * and a message kind it does not know goes ahead of each friend message.
 */
const asNewerRelease = (_peer: PeerKey, stream: Stream): Stream => ({
  send: async (frame) => {
    const message = JSON.parse(new TextDecoder().decode(frame)) as Record<string, unknown>;
    if (FRIEND_KINDS.has(message.type as string)) {
      await stream.send(new TextEncoder().encode(JSON.stringify({ type: "teleport", v: 1 })));
    }
    const capabilities = message.capabilities as { features?: Record<string, number> } | undefined;
    if (capabilities?.features) capabilities.features.teleport = 1;
    return stream.send(new TextEncoder().encode(JSON.stringify({ ...message, future: 1 })));
  },
  frames: () => stream.frames(),
  close: () => stream.close(),
});

/** the transport wrapper for `buildWorld`: peers marked `previous` speak the older wire form, and `sends` alters friend messages. */
export function previousPeers<Name extends CastAddress>(scenario: DeclaredScenario<Name>): (transport: Transport, name: Name) => Transport {
  const persons = new Map(scenario.cast.map((address) => [castAddressSigner(address).key, castKey(addressIdentity(address))]));
  const person = (to: PeerKey) => persons.get(to) ?? to;
  return (transport, name) => {
    const setup = scenario.peers?.[name];
    // the innermost wrapper runs last on send, so the newer fields go on after every other fault.
    if (setup?.newer === true) transport = wrapStreams(transport, asNewerRelease);
    const groupVersion = setup?.features?.groups;
    if (groupVersion !== undefined) transport = rewriting(transport, (message) =>
      message.type === "hello" || message.type === "hello-ok"
        ? { ...message, capabilities: { ...message.capabilities, features: { ...message.capabilities.features, groups: groupVersion } } }
        : message, groupVersion === 1 ? (message) => {
      if (message.type !== "hello" || message.capabilities.features?.groups === 1) return message;
      const { groups: _groups, ...features } = message.capabilities.features ?? {};
      return { ...message, capabilities: { ...message.capabilities, features } };
    } : undefined);
    if (setup?.sends === "unsigned") transport = rewriting(transport, unsigned);
    if (setup?.sends === "unsigned-first-retry") {
      const sent = new Map<string, boolean>();
      transport = rewriting(transport, (message, to) => {
        if (message.type !== "friend-request" || !message.requestId) return message;
        const id = `${to}/${message.requestId}`;
        if (sent.get(id) === true) return message;
        const retry = sent.has(id);
        sent.set(id, retry);
        return retry ? unsigned(message, to) : message;
      });
    }
    if (setup?.sends === "tampered-deadline") transport = rewriting(transport, tamperedDeadline);
    if (setup?.sends === "vouched-claim") transport = rewriting(transport, vouchedClaim);
    if (setup?.sends === "malformed-apps") transport = rewriting(transport, malformedApps);
    if (setup?.alters === "payload") transport = rewriting(transport, forgedPayload);
    // the outermost rewrite runs first on send: an older release writes the message, then the
    // `sends` fault alters what it wrote, as in the rust world.
    if (setup?.previous === true) {
      transport = wrapStreams(transport, refusingAppAdded);
      transport = rewriting(transport, asPreviousRelease(addressIdentity(name), person));
    }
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
