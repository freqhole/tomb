import { expect, it } from "vitest";

import { parsePeerKey } from "../../identity/index.js";
import { cast, castByKey, castKey, castSigner, createSeqIds } from "./cast.js";

it("derives distinct fixture keys and looks them up by key", () => {
  const members = Object.values(cast);
  expect(new Set(members.map(({ key }) => key)).size).toBe(9);
  expect(castKey("nancy")).toBe("ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d");
  for (const member of members) {
    expect(parsePeerKey(member.key).ok).toBe(true);
    expect(castByKey(castKey(member.name))).toBe(member);
    expect(castSigner(member.name).key).toBe(member.key);
  }
  const other = parsePeerKey(`ed25519-v1:${"00".repeat(32)}`);
  if (!other.ok) throw new Error("invalid test key");
  expect(castByKey(other.peer_key)).toBeUndefined();
});

it("sequences ids reproducibly without ambiguous seed and purpose boundaries", () => {
  const left = createSeqIds("one:two");
  const replay = createSeqIds("one:two");
  const ids = [left.next("three"), left.next("three"), left.next("other")];
  expect(ids).toEqual([replay.next("three"), replay.next("three"), replay.next("other")]);
  expect(new Set(ids).size).toBe(3);
  expect(ids[0]).not.toBe(createSeqIds("one").next("two:three"));
  expect(ids[0]).not.toBe(createSeqIds("one:two").next("other"));
});
