// a peer that runs elsewhere (the rust PeerBridge behind tauri, electron or a socket), reached
// over a two-function channel. the json contract is documented once, on rust/src/peer/bridge.rs.
// the bridge answers raw records and this side projects them, so the view-models are built once.

import { z } from "zod";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { outboundRequestFromWire, pendingRequestFromWire } from "../social/core/model/codec.js";
import { parsePresenceAudience } from "../social/profile/presence.js";
import { parseReachability } from "../social/profile/reachability.js";
import type { Peer, PeerCapability, PeerResult } from "./api.js";
import type { Cancel } from "./ports.js";
import { projectSnapshot } from "./snapshot.js";

export interface BridgeRequest {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type BridgeReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly capability?: string } };

export interface BridgeEvent {
  readonly type: string;
}

/** everything a shell forwards: requests one way, change events the other. */
export interface Channel {
  call(request: BridgeRequest): Promise<BridgeReply>;
  onEvent(listener: (event: BridgeEvent) => void): Cancel;
}

export type RemotePeer = Pick<Peer,
  "snapshot" | "subscribe" | "addFriend" | "respondToRequest" | "manageFriend" | "unblock" |
  "setReachability" | "setPresenceAudience">;

const wireSnapshot = z.object({
  key: z.string(),
  name: z.string(),
  edges: z.array(z.unknown()),
  pendingRequests: z.array(z.unknown()),
  outboundRequests: z.array(z.unknown()),
  online: z.array(z.string()),
  audience: z.unknown(),
  reachability: z.unknown(),
  findings: z.array(z.object({ code: z.string(), detail: z.string() })),
});

function peerKey(text: string): PeerKey {
  const parsed = parsePeerKey(text);
  if (!parsed.ok) throw new Error(`the bridge sent an invalid peer key: ${text}`);
  return parsed.peer_key;
}

function result(reply: BridgeReply): PeerResult {
  if (reply.ok) return { ok: true };
  const { code, message, capability } = reply.error;
  if (code === "not_implemented" && capability !== undefined) {
    return { ok: false, reason: "not_implemented", capability: capability as PeerCapability };
  }
  return { ok: false, reason: code === "refused" ? "refused" : "failed", detail: message };
}

export function createRemotePeer(channel: Channel): RemotePeer {
  async function command(method: string, params: Record<string, unknown>): Promise<PeerResult> {
    try {
      return result(await channel.call({ method, params }));
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async snapshot() {
      const reply = await channel.call({ method: "snapshot", params: {} });
      if (!reply.ok) throw new Error(`snapshot failed: ${reply.error.code}: ${reply.error.message}`);
      const wire = wireSnapshot.parse(reply.value);
      const key = peerKey(wire.key);
      const edge = friendEdgeSchema();
      return projectSnapshot({
        snapshot: {
          edges: wire.edges.map((record) => edge.parse(record)),
          pendingRequests: wire.pendingRequests.map((record) => pendingRequestFromWire(record)),
          outboundRequests: wire.outboundRequests.map((record) => outboundRequestFromWire(record)),
        },
        avatars: new Map(),
        profiles: { own: { name: wire.name, bio: null, avatar: null, accent: null, ext: {} }, friends: new Map() },
        identity: { key, card: { displayName: wire.name, bio: "" } },
        online: new Set(wire.online.map(peerKey)),
        audience: parsePresenceAudience(wire.audience),
        reachability: parseReachability(wire.reachability),
        findings: wire.findings,
        versionNotices: {},
        devices: { currentKey: key, now: 0 },
      });
    },
    subscribe(listener) {
      return channel.onEvent((event) => {
        if (event.type === "changed") listener();
      });
    },
    addFriend: (to, introduction) => command("addFriend", { to, introduction }),
    respondToRequest: (requestId, action) => command("respondToRequest", { requestId, action }),
    manageFriend: (personId, action, value) => command("manageFriend", { personId, action, value }),
    unblock: (personId) => command("unblock", { personId }),
    setReachability: (reachability) => command("setReachability", { reachability }),
    setPresenceAudience: (audience) => command("setPresenceAudience", { audience }),
  };
}
