export interface LinkPayload {
  peer_addr: string;
  name: string;
  description: string | null;
  link_node_id?: string;
}

export function encodeLinkPayload(payload: LinkPayload): string {
  return btoa(JSON.stringify(payload));
}

export function decodeLinkPayload(raw: string): LinkPayload | null {
  try {
    const json = atob(decodeURIComponent(raw));
    const obj = JSON.parse(json);
    if (typeof obj.peer_addr !== "string" || typeof obj.name !== "string") return null;
    return obj as LinkPayload;
  } catch {
    return null;
  }
}
