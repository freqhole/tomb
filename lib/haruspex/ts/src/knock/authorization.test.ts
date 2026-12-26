import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import { groupGrantRequiresStrong } from "./authorization.js";
import type { GroupGrantPreview } from "./types.js";
import {
  MemoryGrantPreview,
  MemoryStrongAuthorizer,
} from "../testing/doubles/knock-authorizer.js";

const caller = { nodeId: "admin-a", role: "admin" as const };

describe("knock authorization ports", () => {
  it("validates group roles against the shared preview fixture", () => {
    const cases = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/knock/group-preview.json", import.meta.url), "utf8",
    )) as Array<{
      group: string;
      preview: Omit<GroupGrantPreview, "maxRole"> & { max_role: GroupGrantPreview["maxRole"] };
      requires_strong?: boolean;
      error?: boolean;
    }>;
    for (const item of cases) {
      const { max_role, ...rest } = item.preview;
      const result = groupGrantRequiresStrong(item.group, { ...rest, maxRole: max_role });
      if (item.error) expect(result).toEqual({ ok: false, error: { kind: "invalid-grant-data" } });
      else expect(result).toEqual({ ok: true, value: item.requires_strong });
    }
  });

  it("strong authorization fails closed", async () => {
    const authorizer = new MemoryStrongAuthorizer(new Set(["admin-a:accept"]));
    expect(await authorizer.requireStrong(caller, "accept")).toEqual({
      ok: false,
      error: { kind: "missing-proof" },
    });
    expect(await authorizer.requireStrong(caller, "accept", { proof: "" })).toEqual({
      ok: false,
      error: { kind: "invalid-proof" },
    });
    expect(await authorizer.requireStrong(caller, "accept", { proof: "verified" }))
      .toEqual({
        ok: true,
        value: { operation: "accept", proof: "verified" },
      });
    expect(await authorizer.requireStrong(caller, "other-operation", { proof: "verified" }))
      .toEqual({ ok: false, error: { kind: "invalid-proof" } });
    expect(await authorizer.requireStrong(
      { nodeId: "other", role: "admin" }, "accept", { proof: "verified" },
    )).toEqual({ ok: false, error: { kind: "invalid-proof" } });
  });

  it("grant preview requires the caller admin role and known group", async () => {
    const preview = new MemoryGrantPreview(
      new Set(["admin-a"]),
      new Map([
        ["group-a", {
          group: "group-a",
          resources: [{ app: "skein", resource: "canvas-a", role: "member" }],
          maxRole: "member",
        }],
      ]),
    );
    expect((await preview.preview(caller, "group-a")).ok).toBe(true);
    expect(await preview.preview(caller, "missing")).toEqual({
      ok: false,
      error: { kind: "group-not-found" },
    });
    expect(await preview.preview({ nodeId: "other", role: "admin" }, "group-a"))
      .toEqual({
        ok: false,
        error: { kind: "not-group-admin" },
      });
  });
});
