import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { bumpRev } from "../record/envelope.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { decodeFriendzMessageTolerant, encodeFriendzMessageToJson } from "./codec.js";
import { buildUnsupportedReply } from "./tolerant.js";

type Case = {
  name: string;
  category: "wire" | "wire-snapshot" | "friend-edge" | "friend-edge-invalid";
  source?: string;
  sourceSha256?: string;
  sourceBytesBase64?: string;
  input: unknown;
  edit?: { alias?: string; tombstoneAt?: number };
  expected?: unknown;
  expect?: {
    kind: "core" | "app-extension" | "unsupported" | "error";
    sameWire?: boolean;
    rust?: unknown;
    ts?: unknown;
    droppedEntries?: number;
    messageType?: string;
    reason?: string;
    field?: string;
    v?: number;
    reply?: "none" | "error";
    replyText?: string;
  };
};

const root = new URL("../../../rust/fixtures/compat/", import.meta.url);
const groups = ["current-snapshot", "future", "release-v0.3.32"] as const;
const cases = groups.flatMap((group) => {
  const dir = new URL(`${group}/`, root);
  const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`${group}: no corpus files`);
  return files.flatMap((file) => {
    const entries = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Case[];
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error(`${group}/${file}: no cases`);
    }
    return entries.map((entry) => ({ ...entry, label: `${group}/${file}: ${entry.name}` }));
  });
});

describe("compatibility corpus replay", () => {
  it.each(cases)("$label", (entry) => {
    if (entry.category === "friend-edge-invalid") {
      expect(friendEdgeSchema().safeParse(entry.input).success).toBe(false);
      return;
    }
    if (entry.category === "friend-edge") {
      const parsed = friendEdgeSchema().parse(entry.input);
      expect(parsed).toEqual(entry.input);
      if (!entry.edit) throw new Error("missing edit");
      const edited = entry.edit.tombstoneAt === undefined
        ? { ...parsed, alias: entry.edit.alias }
        : { ...bumpRev(parsed, entry.edit.tombstoneAt), deleted_at: entry.edit.tombstoneAt };
      expect(edited).toEqual(entry.expected);
      expect(friendEdgeSchema().parse(JSON.parse(JSON.stringify(edited)))).toEqual(entry.expected);
      return;
    }
    if (entry.category === "wire-snapshot") {
      if (
        !entry.source ||
        !entry.sourceSha256 ||
        !entry.sourceBytesBase64 ||
        !/^[a-f0-9]{64}$/.test(entry.sourceSha256)
      ) {
        throw new Error("snapshot provenance is incomplete");
      }
      const sourceBytes = Buffer.from(entry.sourceBytesBase64, "base64");
      expect(createHash("sha256").update(sourceBytes).digest("hex")).toBe(entry.sourceSha256);
      expect(JSON.parse(sourceBytes.toString("utf8"))).toEqual(entry.input);
      const outcome = decodeFriendzMessageTolerant(entry.input);
      if (outcome.kind !== "message") throw new Error(`${entry.name}: snapshot is unsupported`);
      const encoded = encodeFriendzMessageToJson(outcome.message);
      const replay = decodeFriendzMessageTolerant(JSON.parse(JSON.stringify(encoded)));
      if (replay.kind !== "message") throw new Error(`${entry.name}: replay is unsupported`);
      expect(encodeFriendzMessageToJson(replay.message)).toEqual(encoded);
      return;
    }
    if (entry.category !== "wire" || !entry.expect) throw new Error("unknown corpus case");
    const expected = entry.expect;
    if (expected.sameWire) expect(expected.rust).toEqual(expected.ts);
    if (expected.kind === "error") {
      expect(() => decodeFriendzMessageTolerant(entry.input)).toThrow();
      return;
    }
    const outcome = decodeFriendzMessageTolerant(entry.input);
    if (expected.kind === "unsupported") {
      expect(outcome).toEqual({
        kind: "unsupported",
        unsupported: {
          messageType: expected.messageType,
          reason: expected.reason,
          ...(expected.v === undefined ? {} : { v: expected.v }),
          ...(expected.field === undefined ? {} : { field: expected.field }),
        },
      });
      if (outcome.kind !== "unsupported") throw new Error("expected unsupported");
      const reply = buildUnsupportedReply(outcome.unsupported);
      expect(reply === null ? "none" : "error").toBe(expected.reply);
      if (reply) expect(reply.message).toBe(expected.replyText);
      return;
    }
    if (outcome.kind !== "message") throw new Error("expected message");
    expect(outcome.message.kind).toBe(expected.kind);
    expect(outcome.droppedEntries ?? 0).toBe(expected.droppedEntries ?? 0);
    const encoded = encodeFriendzMessageToJson(outcome.message);
    expect(encoded).toEqual(expected.ts);
    const replay = decodeFriendzMessageTolerant(JSON.parse(JSON.stringify(encoded)));
    if (replay.kind !== "message") throw new Error("expected replayable message");
    expect(encodeFriendzMessageToJson(replay.message)).toEqual(encoded);
  });
});
