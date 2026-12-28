import type { AppDataPeer, RemotePeer } from "../../../ts/src/peer/peer.js";
import { parsePeerKey, type PeerKey, type PeerKeyParseResult } from "../../../ts/src/identity/index.ts";
import { WallClient, type WallTransport } from "./client.ts";

type Peer = { as(app: string): AppDataPeer; profile?: Pick<RemotePeer["profile"], "get"> };

export type WallConnectResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid" | "friend" | "knock"; readonly detail?: string };

/** the app's share action opens its existing friend/link flow. */
export interface WallShare {
  open(button: HTMLButtonElement): void;
}

/** the app may set the status attached to a wall peer. */
export interface WallAppStatus {
  painting(): Promise<void>;
}

export type WallPeer = Peer & Pick<RemotePeer, "addFriend" | "access">;

export const canJoinWall = (peer: object): peer is WallPeer => "access" in peer && "as" in peer;

// parse a pasted wall authority using Haruspex's canonical peer-key parser.
export const parseWallLink = (link: string): PeerKeyParseResult => {
  return parsePeerKey(link);
};

export async function connectWall(peer: Peer, authority: PeerKey, username?: string): Promise<WallClient> {
  // bind wall app-data operations to this peer and authority.
  const app = peer.as("wall");
  const transport: WallTransport = {
    async subscribe(listener) {
      // receive only messages authenticated as the selected wall authority.
      const subscription = await app.subscribe(data => {
        if (data.from === authority && data.app === "wall") listener(data.body);
      });
      if (!subscription.ok) throw new Error(`wall subscription failed: ${subscription.reason}`);
      return subscription.value;
    },
    async send(body) {
      // send through the scoped app-data facade as this client identity.
      const sent = await app.send(authority, body);
      if (sent !== "delivered") throw new Error(`wall request ${sent}`);
    },
  };
  // use the peer's current profile when the composition does not supply a username.
  const name = username ?? (await peer.profile?.get())?.name;
  if (name === undefined) throw new Error("wall username is unavailable");
  const client = new WallClient(transport, name);
  await client.start();
  return client;
}

/**
 * the first connect asks the wall peer for friendship, then knocks for viewer access; the
 * wall's owner admits it through the normal consent flow.
 */
export async function requestWall(peer: WallPeer, authority: PeerKey, introduction: string): Promise<WallConnectResult> {
  // request friendship with the selected wall authority.
  const friend = await peer.addFriend(authority, introduction);
  if (!friend.ok && friend.reason !== "refused") return { ok: false, reason: "friend", detail: "detail" in friend ? friend.detail : friend.reason };
  // request viewer access to the wall resource as an app-qualified knock.
  const knock = await peer.access.knockForApp("wall", authority, { kind: "resource", resourceId: "wall", requestedRole: "viewer" }, introduction);
  if (!knock.ok && knock.reason !== "already_pending") return { ok: false, reason: "knock", detail: knock.detail };
  return { ok: true };
}
