import { expect, it } from "vitest";
import { extractAddRemoteValue } from "./addRemoteLink";

it("normalizes bare and prefixed keys from pasted QR links", () => {
  const bare = "AB".repeat(32);
  const canonical = `ed25519-v1:${bare.toLowerCase()}`;
  for (const input of [bare, ` ed25519-v1:${bare} `, `https://example.test/?r=${bare}`, `example.test/?r=ed25519-v1:${bare}`]) {
    expect(extractAddRemoteValue(input)).toBe(canonical);
  }
  expect(extractAddRemoteValue("future-v1:ABCD")).toBe("future-v1:abcd");
  expect(extractAddRemoteValue("not a node id")).toBeNull();
});
