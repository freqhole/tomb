import { describe, expect, it, vi } from "vitest";

import { ed25519Signer } from "./ed25519.js";
import { memoizeVerify } from "./memoize-verify.js";
import type { VerifySignature } from "./signing.js";

const key = ed25519Signer(new Uint8Array(32).fill(1)).key;
const bytes = new Uint8Array([1, 2, 3]);
const signature = { suite: "test", value: "valid" };

describe.each(["sync", "async"] as const)("%s verifier", (kind) => {
  const result = (value: boolean) => kind === "sync" ? value : Promise.resolve(value);

  it("preserves the return shape and caches only successful proofs", async () => {
    const inner = vi.fn<VerifySignature>((_key, _bytes, proof) => result(proof.value === "valid"));
    const verify = memoizeVerify(inner);
    const first = verify(key, bytes, signature);
    expect(first instanceof Promise).toBe(kind === "async");
    expect(await first).toBe(true);
    const hit = verify(key, bytes, signature);
    expect(hit instanceof Promise).toBe(kind === "async");
    expect(await hit).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    const bad = { ...signature, value: "invalid" };
    expect(await verify(key, bytes, bad)).toBe(false);
    expect(await verify(key, bytes, bad)).toBe(false);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it("distinguishes every field and evicts the oldest entry", async () => {
    const inner = vi.fn<VerifySignature>(() => result(true));
    const verify = memoizeVerify(inner, 2);
    await verify(key, bytes, signature);
    await verify(key, bytes, { suite: "tes", value: "tvalid" });
    await verify(key, bytes, signature);
    expect(inner).toHaveBeenCalledTimes(2);
    await verify(key, new Uint8Array([1, 2, 4]), signature);
    await verify(key, bytes, signature);
    expect(inner).toHaveBeenCalledTimes(4);
    await verify(ed25519Signer(new Uint8Array(32).fill(2)).key, bytes, signature);
    expect(inner).toHaveBeenCalledTimes(5);
  });
});
