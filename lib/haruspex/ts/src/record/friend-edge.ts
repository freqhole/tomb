import type { z } from "zod";
import type {
  IrohNodeId,
  PeerKey,
} from "../identity/index.js";
import type { ContactProfile } from "../social/profile/contact-profile.js";
import { assertSupportedRecord } from "../social/core/store-error.js";
import type { Envelope } from "./envelope.js";
import type { EnvelopeStore } from "./idb.js";
import { createEnvelopeIdbStore } from "./idb.js";
import type { WithExtraOptions } from "./extra.js";
import { EXTRA_MAX_BYTES } from "./extra.js";
import { friendEdgeRecordSchema } from "./schema.js";

export const FRIEND_EDGE_V = 1;

export interface FriendEdgeRecord extends Envelope {
  peer_key: PeerKey | null;
  peer_key_status: "resolved" | "unresolved";
  iroh_node_id: IrohNodeId | null;
  status: "pending" | "accepted" | "allowed" | "blocked";
  direction: "outbound" | "inbound";
  alias: string | null;
  /** private to this identity; shared only with its authenticated devices. */
  tags: string[];
  /** when the alias was last set, as a sync clock; absent until the edge syncs. */
  alias_hlc?: string;
  /** when each tag was last added or removed, as a sync clock, so siblings merge tags one by one. */
  tag_hlc?: Record<string, string>;
  /** what the friend last told us about itself, stored only from an authenticated friend. */
  card: ContactProfile | null;
  /** when a heartbeat from the friend was last recorded (at most once a minute). */
  last_seen_at: number | null;
  created_at: number;
  ext: Record<string, unknown>;
  [key: string]: unknown;
}

export function friendEdgeSchema(options?: WithExtraOptions): z.ZodType<FriendEdgeRecord> {
  return friendEdgeRecordSchema(options) as z.ZodType<FriendEdgeRecord>;
}

export function createFriendEdgeStore(options: {
  databaseName: string;
  storeName: string;
  schema?: z.ZodType<FriendEdgeRecord>;
}): EnvelopeStore<FriendEdgeRecord> {
  return createEnvelopeIdbStore({
    databaseName: options.databaseName,
    storeName: options.storeName,
    peerKeyPath: "peer_key",
    checkVersion: assertSupportedRecord,
    schema: options.schema ?? friendEdgeSchema({ maxBytes: EXTRA_MAX_BYTES }),
  });
}
