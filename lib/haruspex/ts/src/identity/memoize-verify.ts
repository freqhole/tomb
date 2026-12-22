import { bytesToHex } from "@noble/hashes/utils.js";

import type { VerifySignature } from "./signing.js";

export function memoizeVerify(verify: VerifySignature, max = 4096): VerifySignature {
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError("invalid verification cache size");
  const verified = new Map<string, true | Promise<boolean>>();
  return (key, bytes, signature) => {
    const cacheKey = [key, bytesToHex(bytes), signature.suite, signature.value]
      .map((part) => `${part.length}:${part}`).join("");
    const cached = verified.get(cacheKey);
    if (cached !== undefined) return cached;
    const remember = (result: boolean, asynchronous: boolean) => {
      if (result && max > 0) {
        if (!verified.has(cacheKey) && verified.size >= max) verified.delete(verified.keys().next().value!);
        verified.set(cacheKey, asynchronous ? Promise.resolve(true) : true);
      }
      return result;
    };
    const result = verify(key, bytes, signature);
    return typeof result === "boolean" ? remember(result, false) : result.then((valid) => remember(valid, true));
  };
}
