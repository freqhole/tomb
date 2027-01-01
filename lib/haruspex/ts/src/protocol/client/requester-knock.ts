import type { KnockStatusReply } from "../../knock/types.js";
import type { KnockOutcomeMessage } from "../messages.js";

type RequesterStatus = Exclude<KnockStatusReply["status"], "denied">;
type RequesterReply = Pick<KnockStatusReply, "knockId"> & { status: RequesterStatus; app?: string };

/** callers must authenticate and authorize before sending or applying status. */
export function encodeRequesterKnockOutcomeV1(
  reply: Pick<KnockStatusReply, "knockId" | "status" | "app">,
): KnockOutcomeMessage {
  if (typeof reply.knockId !== "string" || !reply.knockId) throw new Error("knock id is required");
  if (reply.app !== undefined && (!reply.app || reply.app.length > 256)) throw new Error("invalid knock app");
  let status: KnockOutcomeMessage["status"];
  switch (reply.status) {
    case "pending": status = "pending"; break;
    case "accepted": status = "accepted"; break;
    case "declined": status = "denied"; break;
    default: throw new Error("invalid requester knock status");
  }
  return {
    type: "knock-outcome",
    v: 1,
    knockId: reply.knockId,
    status,
    grantedResourceIds: [],
    ...(reply.app === undefined ? {} : { app: reply.app }),
  };
}

/** project a v1 outcome without exposing actor or grant details. */
export function decodeRequesterKnockOutcomeV1(message: KnockOutcomeMessage): RequesterReply | undefined {
  if (
    message.type !== "knock-outcome" || message.v !== 1 ||
    typeof message.knockId !== "string" || !message.knockId ||
    !Array.isArray(message.grantedResourceIds) ||
    (message.app !== undefined && (!message.app || message.app.length > 256))
  ) return undefined;
  switch (message.status) {
    case "pending": return { knockId: message.knockId, status: "pending", ...(message.app && { app: message.app }) };
    case "accepted": return { knockId: message.knockId, status: "accepted", ...(message.app && { app: message.app }) };
    case "denied":
      if (message.grantedRole !== undefined || message.grantedResourceIds.length !== 0) return undefined;
      return { knockId: message.knockId, status: "declined", ...(message.app && { app: message.app }) };
    default: return undefined;
  }
}
