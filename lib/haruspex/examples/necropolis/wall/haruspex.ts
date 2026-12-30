import type { AppConsent, PeerApps, ScopedPeer } from "../../../ts/src/peer/apps.js";
import type { AppDataPeer, RemotePeer } from "../../../ts/src/peer/peer.js";
import type { JoinInviteSource } from "../../../ts/src/solid/ui/requests/join-invite.jsx";
import { WallClient, type WallTransport } from "./client.ts";
import { WALL, type WallTarget } from "./local.ts";

type WallAppDataPeer = Pick<AppDataPeer, "send"> & {
  subscribe(listener: (data: { from: string; app: string; body: unknown }) => void): ReturnType<AppDataPeer["subscribe"]>;
};
type StatusPeer = {
  apps: Pick<PeerApps, "register"> & Partial<Pick<AppConsent, "request">>;
  as(app: string): Partial<Pick<ScopedPeer, "setStatus">>;
};
type Peer = Pick<RemotePeer, "subscribe"> & Partial<Pick<RemotePeer, "callLocalApp">> & {
  as?(app: string): WallAppDataPeer & Partial<Pick<ScopedPeer, "setStatus">>;
  apps?: StatusPeer["apps"];
};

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

/**
 * sets the person's "painting the wall" status through the wall's own app identity. the first
 * paint without consent asks once per session for `status:write`; the person grants it, turns
 * on the wall's activity and can revoke it under connected apps in settings.
 */
export function wallStatus(peer: StatusPeer, now = Date.now): WallAppStatus {
  let asked = false;
  let next = 0;
  return {
    async painting() {
      if (now() < next) return;
      const result = await peer.as(WALL).setStatus?.({ text: "painting the wall", clearAt: now() + 5 * 60_000 });
      if (result?.ok) next = now() + 60_000;
      if (asked || !result || !("decision" in result) || result.decision !== "needs_prompt" || !peer.apps.request) return;
      asked = true;
      await peer.apps.register({ id: WALL, name: "necropolis wall" });
      await peer.apps.request(WALL, { read: [], write: [{ kind: "action", name: "status:write" }] },
        "show \"painting the wall\" as your status while you paint");
    },
  };
}

export type WallPeer = Pick<RemotePeer, "addFriend"> & { access: Pick<RemotePeer["access"], "knockForApp"> };

export const canJoinWall = (peer: object): peer is WallPeer => "access" in peer && "as" in peer;

/** choose the invited wall only after the shared join flow reports an actual grant. */
export function followWallInvite(source: JoinInviteSource, joined: (text: string) => void): JoinInviteSource {
  return {
    async inspect(text) {
      const preview = await source.inspect(text);
      if (!preview || preview.otherApp) return preview;
      return {
        ...preview,
        async join(options) {
          const result = await preview.join(options);
          if (typeof result === "object" && result.status === "joined") joined(text);
          return result;
        },
      };
    },
  };
}

function localTransport(peer: Pick<RemotePeer, "callLocalApp" | "subscribe">): WallTransport {
  let receive: ((message: unknown) => void) | undefined;
  return {
    async subscribe(listener) {
      receive = listener;
      let reading = false;
      let dirty = false;
      const stop = peer.subscribe(async () => {
        dirty = true;
        if (reading) return;
        reading = true;
        try {
          while (dirty && receive) {
            dirty = false;
            const reply = await peer.callLocalApp(WALL, { op: "view" });
            if (reply.ok) receive?.(reply.value);
          }
        } catch {
          // a failed change refresh does not replace the last valid snapshot.
        } finally {
          reading = false;
        }
      });
      return () => { receive = undefined; stop(); };
    },
    async send(body) {
      const reply = await peer.callLocalApp(WALL, body);
      if (!reply.ok) throw new Error(reply.error.message);
      const view = reply.value;
      if (!view || typeof view !== "object" || !("kind" in view) || view.kind !== "snapshot") {
        throw new Error("invalid wall snapshot");
      }
      // direct calls carry their result in the reply, not in the app-data results array.
      receive?.({ ...view, results: [{ id: body.id, error: null }] });
    },
  };
}

function remoteTransport(app: WallAppDataPeer, authority: string): WallTransport {
  return {
    async subscribe(listener) {
      // receive only messages authenticated as the selected wall authority.
      const subscription = await app.subscribe(data => {
        if (data.from === authority && data.app === WALL) listener(data.body);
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
}

export async function connectWall(peer: Peer, target: WallTarget, username: string): Promise<WallClient> {
  const transport = target.hosted
    ? peer.callLocalApp && localTransport({ callLocalApp: peer.callLocalApp, subscribe: peer.subscribe })
    : peer.as && remoteTransport(peer.as(WALL), target.authority);
  if (!transport) throw new Error("wall connection is unavailable");
  const { as, apps } = peer;
  const status = as && apps && wallStatus({ as, apps });
  const client = new WallClient(status ? {
    ...transport,
    async send(body) {
      await transport.send(body);
      if (body.op === "paint") void status.painting().catch(() => undefined);
    },
  } : transport, username);
  await client.start();
  return client;
}

/**
 * the first connect asks the wall peer for friendship, then knocks for viewer access; the
 * wall's owner admits it through the normal consent flow.
 */
export async function requestWall(peer: WallPeer, authority: string, introduction: string): Promise<WallConnectResult> {
  // request friendship with the selected wall authority.
  const friend = await peer.addFriend(authority, introduction);
  if (!friend.ok && friend.reason !== "refused") return { ok: false, reason: "friend", detail: "detail" in friend ? friend.detail : friend.reason };
  // request viewer access to the wall resource as an app-qualified knock.
  const knock = await peer.access.knockForApp(WALL, authority, { kind: "resource", resourceId: WALL, requestedRole: "viewer" }, introduction);
  if (!knock.ok && knock.reason !== "already_pending") return { ok: false, reason: "knock", detail: knock.detail };
  return { ok: true };
}
