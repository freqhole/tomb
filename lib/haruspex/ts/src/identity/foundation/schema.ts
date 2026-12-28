import { z } from "zod";
import { parsePeerKey } from "./peer-key.js";
import type { PeerKey } from "./types.js";

export const peerKeyInput = z.string().transform((text, ctx) => {
  const parsed = parsePeerKey(text);
  if (parsed.ok) return parsed.peer_key;
  ctx.addIssue({ code: "custom", message: "invalid peer key" });
  return z.NEVER;
});

export const peerKeyCanonical = z.custom<PeerKey>((value) => {
  if (typeof value !== "string") return false;
  const parsed = parsePeerKey(value);
  return parsed.ok && parsed.peer_key === value;
});
