// the relay hub's count of held admission copies.

import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import { admitHeld, type HeldCopy } from "./holding.js";

const NOW = 100;
const DEADLINE = 200;
const key = (seed: number) => ed25519Signer(new Uint8Array(32).fill(seed)).key;
const authority = key(1);
const copy = (id: number, app: string, applicant: number, expiresAtMs = DEADLINE): HeldCopy =>
  ({ id: `copy-${id}`, scope: { endpoint: authority, app }, applicant: key(applicant), expiresAtMs });
const four = Array.from({ length: 4 }, (_, n) => copy(n, "necropolis", 41));
const quota = { ok: false, error: "quota" };
const fresh = { ok: true, value: "new" };

describe("admission holding", () => {
  it("holds four per applicant and two hundred per app, counting only live copies", () => {
    expect(admitHeld(four, copy(4, "necropolis", 41), NOW)).toStrictEqual(quota);
    // another app of the same authority has its own count.
    expect(admitHeld(four, copy(4, "garden", 41), NOW)).toStrictEqual(fresh);
    // an expired copy frees its place.
    const freed = [{ ...four[0], expiresAtMs: NOW }, ...four.slice(1)];
    expect(admitHeld(freed, copy(4, "necropolis", 41), NOW)).toStrictEqual(fresh);

    const crowd = Array.from({ length: 200 }, (_, n) => copy(n, "necropolis", 100 + Math.floor(n / 4)));
    expect(admitHeld(crowd, copy(200, "necropolis", 41), NOW)).toStrictEqual(quota);
    expect(admitHeld(crowd.slice(1), copy(200, "necropolis", 41), NOW)).toStrictEqual(fresh);
  });

  it("does not count, refresh or hand a duplicate to someone else", () => {
    expect(admitHeld(four, copy(3, "necropolis", 41, DEADLINE + 50), NOW)).toStrictEqual({ ok: true, value: "duplicate" });
    expect(admitHeld(four, copy(3, "necropolis", 43), NOW)).toStrictEqual({ ok: false, error: "binding" });
    expect(admitHeld(four, copy(3, "garden", 41), NOW)).toStrictEqual({ ok: false, error: "binding" });
  });

  it("lets host caps only tighten", () => {
    const one = [copy(0, "necropolis", 41)];
    expect(admitHeld(one, copy(1, "necropolis", 41), NOW, { perApp: 1 })).toStrictEqual(quota);
    expect(admitHeld(one, copy(1, "necropolis", 41), NOW, { perApp: 500, perApplicant: 1 })).toStrictEqual(quota);
    expect(admitHeld(four, copy(4, "necropolis", 41), NOW, { perApp: 500, perApplicant: 50 })).toStrictEqual(quota);
    expect(admitHeld(four, copy(4, "necropolis", 41), NOW, { perApplicant: Number.NaN })).toStrictEqual(quota);
  });
});
