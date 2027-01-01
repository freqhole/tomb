// the signed request inside the seal, replayed against rust's shared vectors: strict decoding of
// every vector, and the same full or shortened choice, byte count and cut for every sizing case.

import { readFileSync } from "node:fs";

import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import type { DeviceOp } from "../../devices/ops.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import type { Signer } from "../../identity/signing.js";
import { MAX_UNIX_MILLIS, UnixMillisSchema } from "../../social/core/primitives.js";
import { readRequestProfile } from "../../social/profile/contact-profile.js";
import {
  chooseRequest, decodeRequest, intentFingerprint, intentSigningBytes, MAX_PLAINTEXT_BYTES, textCommitment, verifyCarried,
  type Chosen, type Direct,
} from "./request.js";
import { ScopeSchema, type Intent, type Text } from "./schema.js";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const fixture = read("../../../../rust/fixtures/relay/v2/admission-request.json") as {
  maxPlaintextBytes: number; scope: unknown; headerHex: string;
  vectors: { name: string; plaintext: string; refusal: string | null }[];
  choices: { name: string }[];
};
const limits = read("../../../../rust/fixtures/profile/text-limits.json") as { unit: string; repeat: number; suffix: string }[];
const texts = limits.map(({ unit, repeat, suffix }) => unit.repeat(repeat) + suffix);
const header = hexToBytes(fixture.headerHex);
const scope = ScopeSchema.parse(fixture.scope);
const utf8 = new TextEncoder();
const signer = (seed: number) => ed25519Signer(new Uint8Array(32).fill(seed));
const at = (n: number) => UnixMillisSchema.parse(n);

async function history(device: Signer, rotations: number): Promise<DeviceOp[]> {
  const ops = [await createGenesis(device)];
  for (let n = 0; n < rotations; n++) {
    const sibling = signer(42 + n);
    ops.push(await createAddKey(device.key, device, sibling, [ops.at(-1)!.id], at(n * 2 + 1)));
    ops.push(await createRemoveKey(device.key, device, sibling.key, [ops.at(-1)!.id], at(n * 2 + 2)));
  }
  return ops;
}

/** an identity whose second device signs; the proof adds that device. */
async function separateDevice(applicant: Signer, device: Signer): Promise<DeviceOp[]> {
  const genesis = await createGenesis(applicant);
  return [genesis, await createAddKey(applicant.key, applicant, device, [genesis.id], at(1))];
}

const card = (bio: string) => readRequestProfile({
  name: "𝄞".repeat(64), bio, avatar: `blake3:${"ab".repeat(32)}`, accent: -MAX_UNIX_MILLIS,
})!;

const intent = (applicant: Signer, device: Signer, op: Intent["op"], text: Text): Intent => ({
  v: 1, id: "outbox-7f3a", authority: scope.endpoint, app: scope.app, op,
  ...(op === "knock" ? { role: "member" } : { code: "a".repeat(128) }),
  applicant: applicant.key, device: device.key, deadlineMs: 200, commitment: textCommitment(text),
});

async function choose(device: Signer, applicant: Signer, proof: DeviceOp[], op: Intent["op"], text: Text) {
  const logical = intent(applicant, device, op, text);
  const chosen = await chooseRequest(logical, text, proof, header, bytes => device.sign(bytes));
  if (!chosen.ok) throw new Error(chosen.error);
  return { intent: logical, chosen: chosen.value };
}

describe("admission request", () => {
  it("decodes every shared vector strictly, with rust's refusal", async () => {
    for (const { name, plaintext, refusal } of fixture.vectors) {
      const decoded = await decodeRequest(utf8.encode(plaintext), header, scope);
      expect(decoded.ok ? null : decoded.error, name).toBe(refusal?.toLowerCase() ?? null);
    }
    expect(MAX_PLAINTEXT_BYTES).toBe(fixture.maxPlaintextBytes);
  });

  it("encodes a fitting request to rust's exact bytes", async () => {
    const applicant = signer(41);
    const full = { card: card("plays the bassoon."), message: "hi, it is nancy." };
    const { chosen } = await choose(applicant, applicant, await history(applicant, 0), "knock", full);
    const valid = fixture.vectors.find(({ name }) => name === "valid")!.plaintext;
    expect(chosen.kind === "full" && new TextDecoder().decode(chosen.plaintext)).toBe(valid);
  });

  it("keeps all text when it fits and cuts the bio, then the message, then waits", async () => {
    const applicant = signer(41);
    const phone = signer(60);
    const cases: [string, Signer, DeviceOp[], Intent["op"], number, number | undefined][] = [
      ["redeem with maximal card", applicant, await history(applicant, 0), "redeem", 1, undefined],
      ["phone signs a redeem", phone, await separateDevice(applicant, phone), "redeem", 1, undefined],
      ["escaped multiline knock", applicant, await history(applicant, 1), "knock", 0, 3],
      ["max-escaped knock", applicant, await history(applicant, 1), "knock", 1, 4],
      ["knock with longer history", applicant, await history(applicant, 10), "knock", 1, 4],
      ["knock with oversized mandatory history", applicant, await history(applicant, 15), "knock", 1, 4],
    ];
    const summaries = [];
    for (const [name, device, proof, op, bio, message] of cases) {
      const full = { card: card(texts[bio]), message: message === undefined ? "" : texts[message] };
      const { intent, chosen } = await choose(device, applicant, proof, op, full);
      const outcome = ({ full: "full", wait: "wait" } as Record<Chosen["kind"], string>)[chosen.kind] ??
        (chosen.kind === "shortened" && chosen.messageChars === [...full.message].length ? "bio" : "message");
      const [bioChars, messageChars, plaintextBytes] = chosen.kind === "full"
        ? [[...full.card.bio ?? ""].length, [...full.message].length, chosen.plaintext.length]
        : chosen.kind === "shortened" ? [chosen.bioChars, chosen.messageChars, chosen.plaintext.length] : [0, 0, 0];
      summaries.push({ name, op, proofOps: proof.length, outcome, bioChars, messageChars, plaintextBytes });
      if (chosen.kind === "wait") continue;
      const opened = await decodeRequest(chosen.plaintext, header, scope);
      if (!opened.ok) throw new Error(`${name}: ${opened.error}`);
      // the logical intent and the proof are untouched by shortening; only the text is marked.
      expect(opened.value.intent, name).toStrictEqual(intent);
      expect(opened.value.proof, name).toStrictEqual(proof);
      expect(opened.value.shortened, name).toBe(chosen.kind === "shortened");
      if (chosen.kind === "full") expect(opened.value.text, name).toStrictEqual(full);
      else expect(textCommitment(opened.value.text), name).not.toBe(intent.commitment);
    }
    expect(summaries).toStrictEqual(fixture.choices);
  });

  it("refuses a full request whose text does not match its commitment", async () => {
    const applicant = signer(41);
    const full = { card: null, message: "hi" };
    const logical = { ...intent(applicant, applicant, "knock", full), commitment: "0".repeat(64) };
    const chosen = await chooseRequest(logical, full, await history(applicant, 0), header, bytes => applicant.sign(bytes));
    expect(chosen).toStrictEqual({ ok: false, error: "schema" });
  });

  it("refuses repeated keys, fractional numbers and lone surrogates rust's parser refuses", async () => {
    const valid = fixture.vectors.find(({ name }) => name === "valid")!.plaintext;
    for (const plaintext of [
      valid.replace('"deadlineMs":200', '"deadlineMs":200.0'),
      valid.replace('"deadlineMs":200', '"deadlineMs":2e2'),
      valid.replace('"message":"hi, it is nancy."', '"message":"\\ud800"'),
      valid.replace('"proof":[{', '"proof":[{"id":"x",'),
      `\uFEFF${valid}`,
    ]) {
      expect(await decodeRequest(utf8.encode(plaintext), header, scope)).toStrictEqual({ ok: false, error: "schema" });
    }
    expect((await decodeRequest(utf8.encode(` ${valid}\n`), header, scope)).ok).toBe(true);
  });

  it("checks a direct intent against the request it rides with", async () => {
    const applicant = signer(51);
    const device = signer(52);
    const full = { card: card("plays the bassoon."), message: "hi, it is nancy." };
    const logical = intent(applicant, device, "knock", full);
    const carried = { intent: logical, intentSig: await device.sign(intentSigningBytes(logical)) };
    const direct = (role: Intent["role"], by: Signer): Direct =>
      ({ scope, op: "knock", role, applicant: applicant.key, device: by.key });
    const check = async (copy = carried, at = direct("member", device), text: Text = full, now = 100) => {
      const checked = await verifyCarried(copy, at, text, now);
      return checked.ok ? checked.value : checked.error;
    };
    expect(await check()).toStrictEqual(logical);
    // another transport device, another role, or changed text is not this request.
    expect(await check(carried, direct("member", applicant))).toBe("schema");
    expect(await check(carried, direct(undefined, device))).toBe("schema");
    const changed = { ...full, message: "hi, it is sluggo." };
    expect(await check(carried, undefined, changed)).toBe("commitment");
    expect(await check(carried, undefined, full, 200)).toBe("time");
    const forged = { ...carried, intentSig: await applicant.sign(intentSigningBytes(logical)) };
    expect(await check(forged)).toBe("signature");
    // the fingerprint ignores which of the applicant's devices signed.
    expect(intentFingerprint(intent(applicant, applicant, "knock", full))).toBe(intentFingerprint(logical));
    expect(intentFingerprint(intent(applicant, device, "knock", changed))).not.toBe(intentFingerprint(logical));
  });
});
