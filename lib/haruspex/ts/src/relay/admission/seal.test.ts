// the admission seal: rfc 9180's own vector for this suite, then the frame a relay hub holds and
// the authority opens, under an offer issued and decoded the way both runtimes read it.

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { createGenesis } from "../../devices/statement.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import { ADMISSION_SUITE, decodeOffer, issueOffer } from "./offer.js";
import { decodeRequest, textCommitment } from "./request.js";
import {
  checkHeld, deriveKeyPair, generateKeyPair, hpkeOpen, hpkeSeal, offerSelection, openSealed, sealedDeadline,
  sealRequest, selectors, verifyBinding,
} from "./seal.js";

const signer = (seed: number) => ed25519Signer(new Uint8Array(32).fill(seed));

describe("hpke", () => {
  // rfc 9180 a.1.1: dhkem(x25519, hkdf-sha256), hkdf-sha256, aes-128-gcm, base mode, sequence 0.
  it("matches the rfc vector", async () => {
    const recipient = deriveKeyPair(hexToBytes("6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037"));
    expect(bytesToHex(recipient.publicKey)).toBe("3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d");
    expect(bytesToHex(recipient.privateKey)).toBe("4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8");
    const info = hexToBytes("4f6465206f6e2061204772656369616e2055726e");
    const aad = hexToBytes("436f756e742d30");
    const plaintext = hexToBytes("4265617574792069732074727574682c20747275746820626561757479");
    const { enc, ciphertext } = await hpkeSeal(recipient.publicKey, info, aad, plaintext,
      hexToBytes("7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234"));
    expect(bytesToHex(enc)).toBe("37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431");
    expect(bytesToHex(ciphertext)).toBe(
      "f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a");
    expect(await hpkeOpen(recipient.privateKey, enc, info, aad, ciphertext)).toStrictEqual(plaintext);
    await expect(hpkeOpen(recipient.privateKey, enc, info, hexToBytes("00"), ciphertext)).rejects.toThrow();
  });
});

describe("admission seal", () => {
  it("seals a request the authority opens and a relay hub can only check", async () => {
    const authority = signer(1);
    const hub = signer(3);
    const applicant = signer(5);
    const scope = { endpoint: authority.key, app: "garden" };
    const keys = generateKeyPair();
    const token = await issueOffer(
      { scope, suite: ADMISSION_SUITE, publicKey: keys.publicKey, generation: 1, validUntilMs: 10_000 },
      { scope, relay: { app: "club", key: hub.key }, validUntilMs: 10_000 }, authority.sign,
    );
    const offer = await decodeOffer(token!, scope, 100);
    if (!offer.ok) throw new Error(offer.error);
    const selection = offerSelection(offer.value)!;
    const binding = await verifyBinding(selection, offer.value, 100);
    if (!binding.ok) throw new Error(binding.error);

    const text = { card: null, message: "let me in" };
    const intent = {
      v: 1, id: "knock-1", authority: authority.key, app: "garden", op: "knock" as const, applicant: applicant.key,
      device: applicant.key, deadlineMs: 5_000, commitment: textCommitment(text),
    };
    const proof = [await createGenesis(applicant)];
    const made = await sealRequest(binding.value, intent, text, proof, applicant.sign, 100);
    if (!made.ok || made.value === undefined) throw new Error("no sealed copy");
    const { sealed, shortened } = made.value;
    expect(shortened).toBe(false);
    expect(selectors(sealed)?.recipient).toStrictEqual(selection.recipient);
    expect(sealedDeadline(sealed)).toBe(5_000);
    expect(checkHeld(binding.value, sealed, 200).ok).toBe(true);
    expect(checkHeld(binding.value, sealed, 5_000)).toStrictEqual({ ok: false, error: "time" });

    const opened = await openSealed(binding.value, keys, sealed, 200);
    if (!opened.ok) throw new Error(opened.error);
    const request = await decodeRequest(opened.value, sealed.subarray(0, 82), scope);
    expect(request.ok && request.value.text).toStrictEqual(text);
    // another key, or a flipped ciphertext byte, does not open.
    expect((await openSealed(binding.value, generateKeyPair(), sealed, 200)).ok).toBe(false);
    const flipped = sealed.slice();
    flipped[flipped.length - 1] ^= 1;
    expect(await openSealed(binding.value, keys, flipped, 200)).toStrictEqual({ ok: false, error: "crypto" });
    // a frame naming another selection is not this binding's.
    const other = sealed.slice();
    other[2] ^= 1;
    expect(checkHeld(binding.value, other, 200)).toStrictEqual({ ok: false, error: "frame" });
  });
});
