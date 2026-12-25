import { isAvatarKind } from "../../../avatar/messages.js";
import type { MessageClass } from "../../../social/profile/reachability.js";
import { isGroupKind } from "../groups/wire.js";

const decoder = new TextDecoder();

function readString(token: string): string | undefined {
  if (!token.includes("\\")) return token.slice(1, -1);
  try {
    return JSON.parse(token) as string;
  } catch {
    return undefined;
  }
}

export function messageClass(type: unknown): MessageClass {
  if (isAvatarKind(type)) return "profile";
  if (isGroupKind(type)) return "groups";
  switch (type) {
    case "hello":
    case "hello-ok": return "hello";
    case "friend-request": return "friend_request";
    case "friend-accept":
    case "friend-reject":
    case "friend-accept-ack": return "friend_outcome";
    case "knock-request": return "knock_request";
    case "knock-outcome": return "knock_outcome";
    case "haruspex:relay-put": return "relay_put";
    case "haruspex:relay-items": return "relay_items";
    case "haruspex:device-ops": return "device_ops";
    case "heartbeat": return "heartbeat";
    case "profile-request":
    case "profile-response": return "profile";
    default: return "other";
  }
}

/** reads only top-level keys and the type string, leaving payload parsing to the wire codec. */
export function frameClass(frame: Uint8Array): MessageClass {
  const text = decoder.decode(frame);
  const tokens = /[ \t\r\n]*("(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|[{}[\]:,]|[^"{}[\]:, \t\r\n]+)/y;
  const next = () => tokens.exec(text)?.[1];
  if (next() !== "{") return "other";
  let type: unknown;
  for (let key = next(); key !== "}"; key = next()) {
    if (!key?.startsWith('"') || next() !== ":") return "other";
    const value = next();
    if (readString(key) === "type") type = value?.startsWith('"') ? readString(value) : undefined;
    if (value === "{" || value === "[") {
      let depth = 1;
      while (depth > 0) {
        const token = next();
        if (token === undefined) return "other";
        if (token === "{" || token === "[") depth++;
        else if (token === "}" || token === "]") depth--;
      }
    }
    const end = next();
    if (end === "}") break;
    if (end !== ",") return "other";
  }
  return messageClass(type);
}
