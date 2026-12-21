import { expect, it } from "vitest";

import { parsePeerKey } from "../../identity/index.js";
import { cast, castByKey, castKey, createSeqIds } from "./cast.js";

it("derives distinct fixture keys and looks them up by key", () => {
  const members = Object.values(cast);
  expect(new Set(members.map(({ key }) => key)).size).toBe(8);
  expect(castKey("nancy")).toBe("ed25519-v1:b12223092537f62572278a8734711ff88bbf374d4c4090b929aeeb0ea2c178c1");
  for (const member of members) {
    expect(parsePeerKey(member.key).ok).toBe(true);
    expect(castByKey(castKey(member.name))).toBe(member);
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
