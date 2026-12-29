import { parsePeerKey } from "../identity/index.js";
import { InviteInputSchema, InviteResultSchema } from "./codegen/schema.js";
import type { InviteInput, InviteResult } from "./codegen/schema.js";
import type { Channel } from "./ports.js";

export type { InviteInput, InviteResult };

export interface PeerInvites {
  /** reads the authority's record without consuming a use. */
  inspect(input: InviteInput): Promise<InviteResult>;
  /** joins directly; unreachable never queues a join. */
  redeem(input: InviteInput): Promise<InviteResult>;
}

export function parseInviteInput(value: InviteInput) {
  const parsed = InviteInputSchema.safeParse(value);
  const key = parsed.success ? parsePeerKey(parsed.data.authority) : undefined;
  if (!parsed.success || !key?.ok) throw new Error("invalid invite request");
  return { ...parsed.data, authority: key.peer_key };
}

export function parseInviteResult(value: unknown): InviteResult {
  const parsed = InviteResultSchema.safeParse(value);
  if (!parsed.success ||
      (parsed.data.status === "available" && !["viewer", "member"].includes(parsed.data.role)) ||
      (parsed.data.status === "joined" && !["viewer", "member", "admin"].includes(parsed.data.role))) {
    throw new Error("invalid invite reply");
  }
  return parsed.data;
}

export function createRemoteInvites(channel: Channel): PeerInvites {
  async function exchange(op: "inspect" | "redeem", input: InviteInput): Promise<InviteResult> {
    const params = parseInviteInput(input);
    let reply;
    try {
      reply = await channel.call({ method: `invites_${op}`, params });
    } catch {
      throw new Error("invite bridge call failed");
    }
    if (!reply.ok) throw new Error("invite operation failed");
    return parseInviteResult(reply.value);
  }
  return {
    inspect: (input) => exchange("inspect", input),
    redeem: (input) => exchange("redeem", input),
  };
}
