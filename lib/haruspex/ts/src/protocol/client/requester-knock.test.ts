import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeMessage, encodeMessage } from "../codec.js";
import { decodeRequesterKnockOutcomeV1, encodeRequesterKnockOutcomeV1 } from "./requester-knock.js";

const cases = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/protocol/requester-knock/v1.json", import.meta.url),
  "utf8",
)) as Array<{
  reply: { knockId: string; status: "pending" | "accepted" | "declined" };
  wire: Record<string, unknown>;
}>;

describe("requester knock v1 adapter", () => {
  it.each(cases)("round-trips $reply.status through the shipped codec", ({ reply, wire }) => {
    const encoded = encodeMessage({ kind: "core", message: encodeRequesterKnockOutcomeV1(reply) });
    const actual = JSON.parse(new TextDecoder().decode(encoded)) as Record<string, unknown>;
    expect(actual).toEqual({ ...wire, grantedResourceIds: [] });
    const decoded = decodeMessage(encoded);
    expect(decoded.kind).toBe("core");
    if (decoded.kind !== "core" || decoded.message.type !== "knock-outcome") throw new Error("wrong kind");
    expect(decodeRequesterKnockOutcomeV1(decoded.message)).toEqual(reply);
  });

  it("rejects inconsistent declines and strips actor data", () => {
    const base = encodeRequesterKnockOutcomeV1({ knockId: "k", status: "declined" });
    expect(decodeRequesterKnockOutcomeV1({ ...base, grantedRole: "member" })).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, grantedResourceIds: ["private"] })).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, byNodeId: "private" }))
      .toEqual({ knockId: "k", status: "declined" });
    expect(decodeRequesterKnockOutcomeV1({ ...base, v: 0 })).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, v: 2 })).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, knockId: "" })).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, type: "knock-ack" } as never)).toBeUndefined();
    expect(decodeRequesterKnockOutcomeV1({ ...base, grantedResourceIds: undefined } as never)).toBeUndefined();
    expect(encodeRequesterKnockOutcomeV1.bind(null, { knockId: "", status: "declined" })).toThrow();
    expect(encodeRequesterKnockOutcomeV1.bind(null, { knockId: "k", status: "denied" })).toThrow();
  });

  it("preserves app qualification on the status wire", () => {
    const outcome = encodeRequesterKnockOutcomeV1({ knockId: "k", status: "accepted", app: "wall" });
    expect(outcome).toMatchObject({ app: "wall" });
    expect(decodeRequesterKnockOutcomeV1(outcome)).toEqual({ knockId: "k", status: "accepted", app: "wall" });
    expect(decodeRequesterKnockOutcomeV1({ ...outcome, app: "" })).toBeUndefined();
    expect(() => encodeRequesterKnockOutcomeV1({ knockId: "k", status: "accepted", app: "" })).toThrow();
  });
});
