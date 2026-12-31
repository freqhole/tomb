import { readFileSync } from "node:fs";
import { hexToBytes, bytesToHex } from "@noble/hashes/utils.js";
import { expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import type { Signature } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
} from "../core/decision.js";
import {
  evidenceId, removalStatementBytes, signedOriginVerifier, statementBytes, verifyRemoval, type SocialOriginBinding,
} from "./origin.js";

interface Subject {
  readonly kind: string;
  readonly immediate_sender: string;
  readonly target: string;
  readonly event: unknown;
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/signing/statements.json", import.meta.url),
  "utf8",
)) as {
  keys: Record<string, { seed: string; peer_key: string }>;
  raw: { name: string; peer_key: string; message_hex: string; signature: Signature; valid: boolean }[];
  statements: {
    name: string; signer: string; subject: Subject; canonical_hex: string; signature: Signature; evidence_id: string;
  }[];
  verify: { name: string; subject: Subject; signature: Record<string, unknown>; value_repeat_a?: number; valid: boolean }[];
};

function peer(text: string): PeerKey {
  const parsed = parsePeerKey(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.peer_key;
}

/** the binding the service builds: the wire event parsed and written back. */
function binding(subject: Subject): SocialOriginBinding {
  const common = { immediateSender: peer(subject.immediate_sender), target: peer(subject.target) };
  return subject.kind === "incoming_friend_request"
    ? {
        kind: "incoming_friend_request",
        ...common,
        event: incomingFriendRequestToWire(IncomingFriendRequestSchema.parse(subject.event)),
      }
    : {
        kind: "friend_request_outcome",
        ...common,
        event: friendRequestOutcomeEventToWire(FriendRequestOutcomeEventSchema.parse(subject.event)),
      };
}

it("derives the fixture keys from their seeds", () => {
  for (const [name, key] of Object.entries(fixture.keys)) {
    expect(ed25519Signer(hexToBytes(key.seed)).key, name).toBe(key.peer_key);
  }
});

it("verifies raw signatures as the fixture says", async () => {
  for (const item of fixture.raw) {
    const key = parsePeerKey(item.peer_key);
    const valid = key.ok && await verifySignature(key.peer_key, hexToBytes(item.message_hex), item.signature);
    expect(valid, item.name).toBe(item.valid);
  }
});

it("builds the fixture statement bytes, signatures and evidence ids", async () => {
  for (const item of fixture.statements) {
    const subject = binding(item.subject);
    const bytes = statementBytes(subject);
    expect(bytesToHex(bytes), item.name).toBe(item.canonical_hex);
    expect(await ed25519Signer(hexToBytes(fixture.keys[item.signer].seed)).sign(bytes), item.name).toEqual(item.signature);
    expect(evidenceId(item.signature), item.name).toBe(item.evidence_id);
    expect(await signedOriginVerifier.verify(item.signature, subject), item.name)
      .toEqual({ binding: subject, evidenceId: item.evidence_id });
  }
});

it("agrees with every verification case", async () => {
  for (const item of fixture.verify) {
    const signature = item.value_repeat_a === undefined
      ? item.signature
      : { ...item.signature, value: "A".repeat(item.value_repeat_a) };
    expect(await signedOriginVerifier.verify(signature, binding(item.subject)) !== null, item.name).toBe(item.valid);
  }
});

it("never throws on proofs that are not signatures", async () => {
  const subject = binding(fixture.statements[0].subject);
  for (const proof of [null, "text", 7, [], { suite: 1, value: "x" }, { suite: "", value: "x" }]) {
    expect(await signedOriginVerifier.verify(proof, subject)).toBeNull();
  }
});

it("builds the shared removal statement and takes it only from its signing device", async () => {
  const shared = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/friend-remove-statement.json", import.meta.url), "utf8",
  )) as { from: string; to: string; removedAt: number; statement: string };
  const at = shared.removedAt;
  expect(new TextDecoder().decode(removalStatementBytes(peer(shared.from), peer(shared.to), at))).toBe(shared.statement);
  const nancy = ed25519Signer(new Uint8Array(32).fill(41));
  const phone = ed25519Signer(new Uint8Array(32).fill(42));
  const sluggo = peer(shared.to);
  const sign = async (signer: typeof nancy) => signer.sign(removalStatementBytes(nancy.key, sluggo, at));
  const own = await sign(nancy);
  expect(await verifyRemoval(own, nancy.key, sluggo, at, nancy.key)).toBe(true);
  expect(await verifyRemoval(own, nancy.key, sluggo, at + 1, nancy.key)).toBe(false);
  expect(await verifyRemoval(own, nancy.key, sluggo, at, phone.key)).toBe(false);
  const linked = { ...await sign(phone), by: phone.key };
  expect(await verifyRemoval(linked, nancy.key, sluggo, at, phone.key)).toBe(true);
  expect(await verifyRemoval(linked, nancy.key, sluggo, at, nancy.key)).toBe(false);
  expect(await verifyRemoval(undefined, nancy.key, sluggo, at, nancy.key)).toBe(false);
});
