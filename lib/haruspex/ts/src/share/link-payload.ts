import { z } from "zod";
import { parsePeerKey } from "../identity/foundation/peer-key.js";

export interface LinkPayload {
  peer_addr: string;
  name: string;
  description: string | null;
  link_node_id?: string;
}

const MAX_LINK_TEXT = 16_384;
const LinkPayloadSchema = z.strictObject({
  peer_addr: z.string().min(1).max(8192).transform((text, ctx) => {
    const key = parsePeerKey(text);
    if (key.ok) return key.peer_key;
    if (!text.trim().startsWith("{")) return text;
    let address: unknown;
    try {
      address = JSON.parse(text);
    } catch {
      return text;
    }
    const object = z.record(z.string(), z.unknown()).safeParse(address);
    if (!object.success) return text;
    const endpoint = object.data;
    const field = "node_id" in endpoint ? "node_id" : "id" in endpoint ? "id" : undefined;
    if (!field) return text;
    const parsed = typeof endpoint[field] === "string" ? parsePeerKey(endpoint[field]) : undefined;
    if (parsed?.ok) return JSON.stringify({ ...endpoint, [field]: parsed.peer_key });
    ctx.addIssue({ code: "custom", message: "invalid endpoint peer key" });
    return z.NEVER;
  }),
  name: z.string().max(8192),
  description: z.string().max(8192).nullable(),
  link_node_id: z.string().max(8192).transform((text, ctx) => {
    const key = parsePeerKey(text);
    if (key.ok) return key.peer_key;
    ctx.addIssue({ code: "custom", message: "invalid link node id" });
    return z.NEVER;
  }).optional(),
});

export function encodeLinkPayload(payload: LinkPayload): string {
  return btoa(JSON.stringify(LinkPayloadSchema.parse(payload)));
}

export function decodeLinkPayload(raw: string): LinkPayload | null {
  if (raw.length > MAX_LINK_TEXT) return null;
  try {
    const json = atob(decodeURIComponent(raw));
    const result = LinkPayloadSchema.safeParse(JSON.parse(json));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
