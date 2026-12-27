import { z } from "zod";

export interface LinkPayload {
  peer_addr: string;
  name: string;
  description: string | null;
  link_node_id?: string;
}

const MAX_LINK_TEXT = 16_384;
const LinkPayloadSchema = z.strictObject({
  peer_addr: z.string().min(1).max(8192),
  name: z.string().max(8192),
  description: z.string().max(8192).nullable(),
  link_node_id: z.string().max(8192).optional(),
});

export function encodeLinkPayload(payload: LinkPayload): string {
  return btoa(JSON.stringify(payload));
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
