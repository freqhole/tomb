import { expect, it } from "vitest";
import { mergeRecord, type SyncRecord } from "./merge.js";
import { parseSyncRecord } from "./records.js";

const origin = "ed25519-v1:8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
const at = (wall: number) => `${String(wall).padStart(16, "0")}:0000000000000000:${origin}`;
const settings = (wall: number, fields: Record<string, unknown>) => ({
  kind: "peer_settings",
  record: {
    id: "peer_settings", v: 1, rev: 1, updated_at: wall, deleted_at: null, hlc: at(wall), origin,
    field_hlc: Object.fromEntries(Object.keys(fields).map((field) => [field, at(wall)])), ...fields,
  },
});

it("reads a settings record from an older release that still syncs reachability", () => {
  expect(parseSyncRecord(settings(1700000000000, { audience: "everyone", reachability: "open" }))).toBeDefined();
});

it("merges the known settings and leaves reachability unread", () => {
  const local = parseSyncRecord(settings(1700000000000, { audience: "friends", requests: "allowed" })) as SyncRecord;
  const remote = parseSyncRecord(settings(1700000001000, {
    audience: "everyone", requests: "not_allowed", reachability: "nobody",
  })) as SyncRecord;
  const result = mergeRecord(local, remote, 1700000002000);
  expect(result).toMatchObject({ action: "merge", record: { record: { audience: "everyone", requests: "not_allowed" } } });
  expect("record" in result && result.record.record.reachability).toBeUndefined();
});
