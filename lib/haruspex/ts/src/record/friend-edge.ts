import { z } from "zod";
import type {
  IrohNodeId,
  PeerKey,
} from "../identity/index.js";
import { parsePeerKey } from "../identity/index.js";
import { ContactProfileSchema, type ContactProfile } from "../social/profile/contact-profile.js";
import { MAX_TAG_CLOCKS, validTagList } from "../social/friend/labels.js";
import { assertSupportedRecord } from "../social/core/store-error.js";
import type { Envelope } from "./envelope.js";
import type { EnvelopeStore } from "./idb.js";
import { createEnvelopeIdbStore } from "./idb.js";
import type { WithExtraOptions } from "./extra.js";
import { EXTRA_MAX_BYTES, withExtra } from "./extra.js";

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

const safeInteger = z.number().safe().refine(Number.isInteger);
const clockText = z.string().max(290);
const peerKeySchema = z.custom<PeerKey>((value) => {
  if (typeof value !== "string") return false;
  const parsed = parsePeerKey(value);
  return parsed.ok && parsed.peer_key === value;
});

const irohNodeIdSchema = z.object({
  transport: z.literal("iroh"),
  node_id: z.string().min(1),
});

export function friendEdgeSchema(options?: WithExtraOptions): z.ZodType<FriendEdgeRecord> {
  const shape = {
    id: z.string().min(1),
    record_id: z.never().optional(),
    node_id: z.never().optional(),
    rev: z.number().nonnegative().safe().refine(Number.isInteger),
    updated_at: safeInteger,
    deleted_at: z.number().safe().refine(Number.isInteger).nullable().default(null),
    v: z.number().positive().safe().refine(Number.isInteger),
    hlc: z.string().optional(),
    origin: peerKeySchema.nullish(),
    peer_key: peerKeySchema.nullable(),
    peer_key_status: z.enum(["resolved", "unresolved"]),
    iroh_node_id: irohNodeIdSchema.nullable(),
    status: z.enum(["pending", "accepted", "allowed", "blocked"]),
    direction: z.enum(["outbound", "inbound"]),
    alias: z.string().nullable(),
    tags: z.array(z.string()).refine(validTagList, { message: "invalid friend tags" }),
    alias_hlc: clockText.optional(),
    tag_hlc: z.record(z.string().refine((tag) => validTagList([tag])), clockText)
      .refine((clocks) => Object.keys(clocks).length <= MAX_TAG_CLOCKS, { message: "too many tag clocks" }).optional(),
    card: ContactProfileSchema.nullable(),
    last_seen_at: safeInteger.nullable(),
    created_at: safeInteger,
    ext: z.record(z.string(), z.unknown()).optional().default({}),
  };

  return withExtra(z.object(shape), options).superRefine((record, ctx) => {
    const resolved = record.peer_key_status === "resolved";
    if (resolved !== (record.peer_key !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["peer_key_status"],
        message: "peer_key_status must be resolved iff peer_key is present",
      });
    }
  }) as z.ZodType<FriendEdgeRecord>;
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
