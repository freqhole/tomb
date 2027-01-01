import { expect, it } from "vitest";
import { mergeRecord, stampLabels, type SyncRecord } from "./merge.js";
import { parseSyncRecord } from "./records.js";

const origin = "ed25519-v1:8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
const friend = "ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d";
const at = (wall: number) => `${String(wall).padStart(16, "0")}:0000000000000000:${origin}`;
const edge = (wall: number, tags: string[], alias: string | null = null) => parseSyncRecord({
  kind: "friend_edge",
  record: {
    id: "edge-0", v: 1, rev: 1, updated_at: wall, deleted_at: null, hlc: at(wall), origin,
    peer_key: friend, peer_key_status: "resolved", status: "accepted", direction: "outbound",
    alias, tags, created_at: 1700000000000,
  },
}) as SyncRecord;
const labels = (result: ReturnType<typeof mergeRecord>) =>
  "record" in result ? { tags: result.record.record.tags, alias: result.record.record.alias } : undefined;

it("keeps both devices' tag edits and the newer alias", () => {
  const base = edge(1700000000000, ["old band"]);
  const mine = stampLabels(base.record, edge(1700000001000, ["old band", "work"], "fritz"));
  const theirs = stampLabels(base.record, edge(1700000002000, ["school"]));
  const result = mergeRecord(mine, theirs, 1700000003000);
  expect(result).toMatchObject({ action: "merge", restamp: true });
  expect(labels(result)).toEqual({ tags: ["school", "work"], alias: "fritz" });
  expect(mergeRecord(theirs, mine, 1700000003000)).toMatchObject({
    action: "merge", record: { record: { tags: ["school", "work"], alias: "fritz" } },
  });
});

it("reads a newer record without label clocks as its whole tag list", () => {
  const mine = stampLabels(edge(1700000000000, []).record, edge(1700000001000, ["work"]));
  expect(mergeRecord(mine, edge(1700000002000, ["school"]), 1700000003000))
    .toMatchObject({ action: "take", record: { record: { tags: ["school"] } } });
});

it("keeps the newer side's tags first and reports the ones past the per-friend bound", () => {
  const base = edge(1700000000000, []);
  const named = (prefix: string) => Array.from({ length: 10 }, (_, index) => `${prefix} ${index}`);
  const mine = stampLabels(base.record, edge(1700000001000, named("mine")));
  const theirs = stampLabels(base.record, edge(1700000002000, named("theirs")));
  const result = mergeRecord(mine, theirs, 1700000003000);
  expect(result).toMatchObject({ action: "merge", restamp: true, dropped: 4 });
  expect(labels(result)?.tags).toEqual([...named("theirs"), ...named("mine").slice(0, 6)]);
});
