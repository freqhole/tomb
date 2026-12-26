import { hexDecode, hexEncode } from "./hex.js";
import type { IrohNodeId, LegacyIrohMigrationFact, PeerKey } from "./types.js";

export function peerKeyFromLegacyIrohNodeId(
  nodeId: IrohNodeId,
  migrationFact: LegacyIrohMigrationFact,
):
  | { ok: true; peer_key: PeerKey }
  | { ok: false; error: "invalid_node_id" | "migration_fact_not_applicable" } {
  if (migrationFact !== "legacy_ed25519_v1_verified") {
    return { ok: false, error: "migration_fact_not_applicable" };
  }
  if (
    !nodeId ||
    typeof nodeId !== "object" ||
    nodeId.transport !== "iroh" ||
    typeof nodeId.node_id !== "string" ||
    nodeId.node_id.length !== 64 ||
    !/^[0-9a-f]{64}$/.test(nodeId.node_id)
  ) {
    return { ok: false, error: "invalid_node_id" };
  }
  const publicKey = hexDecode(nodeId.node_id);
  if (!publicKey) {
    return { ok: false, error: "invalid_node_id" };
  }
  const peerKey = `ed25519-v1:${nodeId.node_id}` as PeerKey;
  return { ok: true, peer_key: peerKey };
}

export function legacyFriendRecordId(nodeId: IrohNodeId):
  | { ok: true; record_id: string }
  | { ok: false; error: "invalid_node_id" } {
  if (
    !nodeId ||
    typeof nodeId !== "object" ||
    nodeId.transport !== "iroh" ||
    typeof nodeId.node_id !== "string"
  ) {
    return { ok: false, error: "invalid_node_id" };
  }
  const bytes = new TextEncoder().encode(nodeId.node_id);
  return { ok: true, record_id: `legacy:${hexEncode(bytes)}` };
}
