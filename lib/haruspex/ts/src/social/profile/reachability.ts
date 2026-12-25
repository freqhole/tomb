export const REACHABILITY = ["open", "friends", "nobody"] as const;
export type Reachability = typeof REACHABILITY[number];
export const DEFAULT_REACHABILITY: Reachability = "friends";

export type MessageClass =
  | "hello" | "friend_request" | "friend_outcome" | "relay_put"
  | "relay_items" | "heartbeat" | "profile" | "device_ops" | "groups" | "knock_request" | "knock_outcome" | "other";

export function parseReachability(value: unknown): Reachability {
  return value === "open" || value === "friends" ? value : "nobody";
}

export function decideReachability(
  reachability: Reachability,
  edge: "none" | "pending" | "accepted" | "allowed" | "blocked",
  message: MessageClass,
  hasOutboundPending: boolean,
): "answer" | "process_silently" | "drop" {
  if (edge === "blocked") return "drop";
  switch (reachability) {
    case "open": return "answer";
    case "friends":
      if (edge === "accepted" || edge === "allowed") return "answer";
      if (message === "friend_request" || (message === "friend_outcome" && hasOutboundPending)) {
        return "process_silently";
      }
      return "drop";
    default: return "drop";
  }
}
