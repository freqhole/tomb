import { hexDecode, hexEncode } from "../identity/foundation/hex.js";
import { formatPeerKey, parsePeerKey } from "../identity/foundation/peer-key.js";
import type { PeerKey } from "../identity/foundation/types.js";

const schemes: Readonly<Record<string, {
  decode(nodeId: string): Uint8Array | undefined;
  encode(publicKey: Uint8Array): string;
}>> = {
  "ed25519-v1": {
    decode: nodeId => /^[0-9a-f]{64}$/.test(nodeId) ? hexDecode(nodeId) ?? undefined : undefined,
    encode: hexEncode,
  },
};

/**
 * node-key authentication requires a mapping for the node's key scheme. add a row when
 * the node id identifies that scheme unambiguously, or use the signed bind strategy instead.
 */
export function peerKeyFromNodeId(nodeId: string): PeerKey | undefined {
  let result: PeerKey | undefined;
  for (const [scheme, mapping] of Object.entries(schemes)) {
    const bytes = mapping.decode(nodeId);
    if (!bytes) continue;
    const parsed = formatPeerKey(scheme, bytes);
    if (!parsed.ok) continue;
    if (result !== undefined) return undefined;
    result = parsed.peer_key;
  }
  return result;
}

export function nodeIdFromPeerKey(key: PeerKey): string | undefined {
  const parsed = parsePeerKey(key);
  if (!parsed.ok) return undefined;
  const scheme = key.slice(0, key.indexOf(":"));
  const mapping = Object.hasOwn(schemes, scheme) ? schemes[scheme] : undefined;
  if (!mapping) return undefined;
  const nodeId = mapping.encode(parsed.parsed.public_key);
  return peerKeyFromNodeId(nodeId) === key ? nodeId : undefined;
}
