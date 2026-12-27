// peer-address helpers: classify and normalize the strings apps use to
// address a peer. a `peer_addr` may be a bare 64-hex iroh node id, or a
// json endpoint blob carrying the node id under `node_id` (full endpoint
// dumps) or `id` (compact share forms); anything else is treated as an
// http url.

import { parsePeerKey } from "../identity/foundation/peer-key.js";

/** true when `value` is an iroh node id, with or without its key prefix. */
export function isValidNodeId(value: string): boolean {
  const parsed = parsePeerKey(value);
  return parsed.ok && parsed.peer_key.startsWith("ed25519-v1:");
}

/**
 * extract the 64-hex node id from a `peer_addr` string (bare id or json
 * endpoint blob). falls back to returning the raw value when it cannot
 * be parsed.
 */
export function extractNodeId(peerAddr: string): string {
  const trimmed = peerAddr.trim();
  const key = parsePeerKey(trimmed);
  if (key.ok && key.peer_key.startsWith("ed25519-v1:")) {
    return key.peer_key.slice("ed25519-v1:".length);
  }
  try {
    const parsed = JSON.parse(trimmed) as { node_id?: unknown; id?: unknown };
    const id = typeof parsed?.node_id === "string" ? parsed.node_id : parsed?.id;
    if (typeof id === "string") {
      const key = parsePeerKey(id);
      return key.ok && key.peer_key.startsWith("ed25519-v1:")
        ? key.peer_key.slice("ed25519-v1:".length) : id;
    }
  } catch {
    // not json
  }
  return peerAddr;
}

/** build the share URL used by the node-id QR code. */
export function buildNodeShareUrl(peerAddr: string, webHost: string): string {
  const nodeId = extractNodeIdStrict(peerAddr);
  if (!nodeId) throw new Error("invalid iroh node id");
  const key = parsePeerKey(nodeId);
  if (!key.ok) throw new Error("invalid iroh node id");
  return `${webHost}/?r=${key.peer_key}`;
}

/** strict variant: null when a 64-hex node id could not be derived. */
export function extractNodeIdStrict(peerAddr: string): string | null {
  const id = extractNodeId(peerAddr);
  const parsed = parsePeerKey(id);
  return parsed.ok && parsed.peer_key.startsWith("ed25519-v1:")
    ? parsed.peer_key.slice("ed25519-v1:".length) : null;
}

/** a classified peer target: p2p (addressed by node id / endpoint json)
 *  or http (addressed by base url). */
export type PeerTarget = { type: "p2p"; peerAddr: string } | { type: "http"; url: string };

/**
 * classify raw user input as a p2p peer address or an http url.
 *
 * - an iroh node id, optionally key-prefixed, is p2p
 * - a peer key for another scheme is not an iroh or HTTP address
 * - a json blob with a valid iroh `id` or `node_id` field is a full endpoint (p2p)
 * - anything else is treated as an http url, scheme-prefixed with
 *   `defaultScheme` when missing and trailing-slash trimmed
 *
 * returns null for empty input. url VALIDITY is not checked here - the
 * caller decides how to validate/normalize further.
 */
export function parsePeerAddress(
  input: string,
  defaultScheme: "http" | "https" = "https"
): PeerTarget | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const key = parsePeerKey(trimmed);
  if (key.ok && !key.peer_key.startsWith("ed25519-v1:")) return null;
  const nodeId = extractNodeIdStrict(trimmed);
  if (nodeId && !trimmed.startsWith("{")) {
    return { type: "p2p", peerAddr: nodeId };
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { node_id?: unknown; id?: unknown };
      if (typeof parsed?.id === "string" || typeof parsed?.node_id === "string") {
        const field = typeof parsed.node_id === "string" ? "node_id" : "id";
        const id = parsed[field];
        if (typeof id !== "string") return null;
        const key = parsePeerKey(id);
        if (!key.ok || !key.peer_key.startsWith("ed25519-v1:")) return null;
        const node = key.peer_key.slice("ed25519-v1:".length);
        if (parsed[field] !== node) return { type: "p2p", peerAddr: JSON.stringify({ ...parsed, [field]: node }) };
        return { type: "p2p", peerAddr: trimmed };
      }
    } catch {
      // not valid json, fall through to url handling
    }
  }

  let url = trimmed;
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = `${defaultScheme}://${url}`;
  }
  url = url.replace(/\/+$/, "");
  return { type: "http", url };
}
