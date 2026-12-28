import { z } from "zod";

import { peerKeyInput } from "../../identity/foundation/schema.js";

const accountIdSchema = z.string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
const stableTextSchema = z.string().min(1).refine(isWellFormedUnicode);

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const socialOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("peer"),
    peer: z.string().transform((value, ctx) => {
      const parsed = peerKeyInput.safeParse(value);
      if (parsed.success) return parsed.data;
      ctx.addIssue({ code: "custom", message: "invalid owner peer key" });
      return z.NEVER;
    }),
  }),
  z.strictObject({
    kind: z.literal("account"),
    accountId: accountIdSchema,
  }),
  z.strictObject({
    kind: z.literal("app"),
    namespace: stableTextSchema,
    stableId: stableTextSchema,
  }),
]);

export type SocialOwner = z.output<typeof socialOwnerSchema>;

export function parseSocialOwner(owner: z.input<typeof socialOwnerSchema>): SocialOwner {
  return Object.freeze(socialOwnerSchema.parse(owner));
}

function hex(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export function socialOwnerKey(owner: z.input<typeof socialOwnerSchema>): string {
  const parsed = parseSocialOwner(owner);
  switch (parsed.kind) {
    case "peer":
      return parsed.peer;
    case "account":
      return `account:v1:${parsed.accountId}`;
    case "app":
      return `app:v1:${hex(parsed.namespace)}:${hex(parsed.stableId)}`;
  }
}
