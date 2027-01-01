import { sha256 } from "@noble/hashes/sha256.js";
import { describe, expect, inject, it } from "vitest";

import type { PeerKey } from "../../../identity/index.js";
import { createMemorySealStore } from "../../../seal/memory.js";
import { castKey } from "../../../testing/peer/cast.js";
import { createManagedSeal, type ManagedSeal } from "./seal.js";

const options = { current_suite: "mls-1", tickets: { suites: ["mls-1"], per_suite: 2, last_resort: 1, refill_below: 1 } };
const decoder = new TextDecoder();
const key = (seal: ManagedSeal) => seal.device as PeerKey;
const texts = (opened: { chats: readonly { body: Uint8Array }[] }) => opened.chats.map(({ body }) => decoder.decode(body));

/** nancy's device seals "hi" to sluggo's laptop and linked phone; answers the phone's welcome and message. */
async function linked(phoneKnowsLaptop: boolean) {
  const now = 1_000;
  const [nancy, sluggo] = [castKey("nancy"), castKey("sluggo")];
  const [writer, laptop, phone] = await Promise.all(([["nancy", nancy], ["laptop", sluggo], ["phone", sluggo]] as const).map(([name, identity]) =>
    createManagedSeal({ store: createMemorySealStore(), me: { seed: sha256(`ack:${name}`), identity }, options, rngSeed: sha256(`rng:${name}`) })));
  await writer.learn(sluggo, [key(laptop), key(phone)], [...await laptop.offer(key(writer), now), ...await phone.offer(key(writer), now)], now);
  await phone.learn(nancy, [key(writer)], [], now);
  if (phoneKnowsLaptop) await phone.learn(sluggo, [key(laptop)], [], now);
  const items = [...await writer.seal(sluggo, "haruspex:chat", new TextEncoder().encode("hi"), now)];
  for (const item of [...items]) items.push(...await writer.acked(item.out, "delivered", now));
  const [welcome, message] = items.filter((item) => item.device === phone.device).map((item) => item.sealed);
  return {
    now, sluggo, laptop, phone, welcome, message,
    free: () => [writer, laptop, phone].forEach((seal) => seal.free()),
  };
}

describe.skipIf(!inject("sealWasm"))("managed seal acknowledgement", () => {
  it("acknowledges an item it stored before the welcome, opens it once the welcome comes, and once only", async () => {
    const { now, phone, welcome, message, free } = await linked(true);
    try {
      expect(await phone.open(message, now)).toMatchObject({ chats: [], taken: true });
      const joined = await phone.open(welcome, now);
      expect([texts(joined), joined.taken]).toEqual([["hi"], true]);
      const again = await phone.open(message, now);
      expect([texts(again), again.taken]).toEqual([[], true]);
    } finally {
      free();
    }
  });

  it("acknowledges items it cannot open before it knows its sibling, and hands the message out when it learns it", async () => {
    const { now, sluggo, laptop, phone, welcome, message, free } = await linked(false);
    try {
      expect(await phone.open(message, now)).toMatchObject({ chats: [], taken: true });
      expect(await phone.open(welcome, now)).toMatchObject({ chats: [], taken: true });
      expect(texts(await phone.learn(sluggo, [key(laptop)], [], now))).toEqual(["hi"]);
      for (const item of [welcome, message]) expect(await phone.open(item, now)).toMatchObject({ chats: [], taken: true });
    } finally {
      free();
    }
  });
});
