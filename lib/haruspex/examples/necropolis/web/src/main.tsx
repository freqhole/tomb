import { render } from "solid-js/web";
import { batch, createEffect, createMemo, createResource, createSignal, on, onCleanup, Show, type Accessor, type Setter } from "solid-js";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { parsePeerKey } from "../../../../ts/src/identity/index.ts";
import { createRemoteBootstrap, openWebBootstrap, type Peer, type PeerSnapshot, type RemotePeer } from "../../../../ts/src/peer/peer.ts";
import { createJoinInviteSource, FirstRunFlow, JoinInvite, SocialPanel, useT, type JoinInviteSource } from "../../../../ts/src/solid/ui/index.ts";
import { AppInviteSheet } from "../../../../ts/src/solid/ui/apps/app-invite-sheet.jsx";
import { createPeerAppDirectory, createPeerInviteDirectory } from "../../../../ts/src/solid/ui/apps/peer-invite-directory.js";
import { castSeed, createHttpChannel } from "../../../../ts/src/testing/index.ts";
import { WallApp, type WallConnection } from "../../wall/app.tsx";
import {
  canJoinWall, connectWall, followWallInvite, requestWall,
} from "../../wall/haruspex.ts";
import { castWallLink, wallInviteAuthority } from "../../wall/link.ts";
import type { WallClient, WallRole } from "../../wall/client.ts";
import { createWallSession, localWall, selectWall, wallTargets, WALL } from "../../wall/local.ts";
import { messages } from "../../wall/messages.ts";
import "@freqhole/haruspex/theme.css";

const root = document.getElementById("root");
if (!root) throw new Error("necropolis root element is missing");
const query = new URLSearchParams(location.search);
// NAME=<cast> runs as that seeded cast member in memory; otherwise as the user's own persisted identity.
const seed = import.meta.env.VITE_NECROPOLIS_NAME || undefined;
const wallKey = `necropolis.wall.${seed ?? "me"}`;
// set once this identity has tried the cast's wall, so the automatic connect happens only once.
const autoKey = `${wallKey}.auto`;
const inviteResource = { resourceId: WALL, resourceName: messages.appName };
const shareConfig = location.protocol === "https:" && !query.has("bridge")
  ? { shareUrls: [location.origin + location.pathname] } : undefined;

async function start() {
  const bridge = query.get("bridge");
  if (bridge) return createRemoteBootstrap(createHttpChannel(bridge, query.get("token") ?? ""));
  const { shellChannel } = await import("../../shell/bridge.js");
  if (shellChannel) return createRemoteBootstrap(shellChannel);

  return openWebBootstrap({
    ...(seed ? { seed: castSeed(seed), storage: "memory" as const } : { appName: "necropolis" }),
    policy: { reachability: "friends", presence: "friends" },
    async middenFactory(secretKey) {
      const options = new MiddenNodeOptions();
      if (secretKey) options.secret_key = secretKey;
      options.extra_alpns = ["haruspex/1"];
      return MiddenNode.create_with_options(options);
    },
  });
}

function Necropolis(props: {
  peer: Peer | RemotePeer;
  preferred: Accessor<string | undefined>;
  setPreferred: Setter<string | undefined>;
  joinSource: JoinInviteSource;
}) {
  const t = useT();
  const { peer, preferred, setPreferred, joinSource } = props;
  const saved = parsePeerKey(localStorage.getItem(wallKey) ?? "");
  const [requested, setRequested] = createSignal(saved.ok ? saved.peer_key : undefined);
  const [castLink, setCastLink] = createSignal<string>();
  const [client, setClient] = createSignal<WallClient>();
  const [openFailed, setOpenFailed] = createSignal(false);
  const [attempt, retry] = createSignal(0);
  const [tried, setTried] = createSignal(localStorage.getItem(autoKey) !== null);
  const [revision, refresh] = createSignal(0);
  const [snapshot] = createResource<PeerSnapshot | undefined, number>(revision, (_, { value }) => peer.snapshot().catch(() => value));
  const walls = createMemo(() => {
    const state = snapshot.latest;
    return state ? wallTargets(state) : [];
  });
  const target = createMemo(() => {
    const state = snapshot.latest;
    const pending = requested() !== state?.self.id ? requested() : undefined;
    return state && selectWall(walls(), preferred() ?? pending, pending);
  }, undefined, { equals: (a, b) => a?.authority === b?.authority && a?.hosted === b?.hosted });
  const select = createWallSession(setClient, () => setOpenFailed(true));
  void castWallLink().then(setCastLink);
  onCleanup(peer.subscribe(() => refresh(value => value + 1)));
  onCleanup(() => { void select(); });
  createEffect(on([target, attempt], ([wall]) => {
    setOpenFailed(false);
    const name = snapshot.latest?.self.name;
    void select(wall && name !== undefined ? () => connectWall(peer, wall, name) : undefined);
  }));
  createEffect(on([walls, requested], ([next, pending], previous) => {
    const selected = preferred();
    if (snapshot.latest && selected && previous?.[0].some(wall => wall.authority === selected)
      && !next.some(wall => wall.authority === selected) && next.length) {
      setPreferred(next[0].authority);
    }
    if (pending && next.some(wall => !wall.hosted && wall.authority === pending)) {
      // an admitted wall now lives in joinedApps; a later removal must not reopen a saved link.
      localStorage.removeItem(wallKey);
      setRequested(undefined);
    }
  }));

  const [flow, setFlow] = createSignal<{ kind: "share" } | { kind: "join"; text?: string }>();
  const closeFlow = () => setFlow(undefined);
  let dialog!: HTMLDialogElement;
  const localApps = "administeredResources" in peer
    ? createPeerAppDirectory(peer, () => target()?.hosted ? revision() : false) : undefined;
  const wallAdmin = () => localApps?.apps.find(app => app.id === WALL);
  const inviteDirectory = "admin" in peer && peer.shares
    ? createPeerInviteDirectory(() => flow()?.kind === "share" ? localApps : undefined, peer, () => shareConfig, () => false).directory
    : () => undefined;
  createEffect(() => {
    const next = flow();
    if (next?.kind === "share" && !wallAdmin()) closeFlow();
    else if (next && !dialog.open) dialog.showModal();
    else if (!next && dialog.open) dialog.close();
  });

  const shareSource = peer.shares?.list({ app: WALL });
  const [shares, setShares] = createSignal(shareSource?.items() ?? []);
  if (shareSource) onCleanup(shareSource.subscribe(() => setShares(shareSource.items())));

  const connection: WallConnection | undefined = canJoinWall(peer) ? {
    get wall() { return requested(); },
    get castLink() { return castLink(); },
    get auto() { return snapshot.latest !== undefined && !tried() && !requested() && !target(); },
    async connect(link) {
      const parsed = parsePeerKey(link);
      if (!parsed.ok) return { ok: false, reason: "invalid", detail: parsed.error };
      if (parsed.peer_key === snapshot.latest?.self.id) return { ok: false, reason: "invalid" };
      localStorage.setItem(autoKey, "1");
      setTried(true);
      const result = await requestWall(peer, parsed.peer_key, messages.introduction);
      if (!result.ok) return result;
      localStorage.setItem(wallKey, parsed.peer_key);
      batch(() => { setRequested(parsed.peer_key); setPreferred(parsed.peer_key); });
      return result;
    },
    joinInvite: () => setFlow({ kind: "join" }),
    disconnect() {
      localStorage.removeItem(wallKey);
      batch(() => { setRequested(undefined); setPreferred(undefined); });
    },
  } : undefined;

  return <>
    <WallApp data={client()} connection={connection} selection={{
      get active() { return target()?.authority; },
      get failed() { return openFailed(); },
      get walls() {
        const friends = snapshot.latest?.friends.groups.flatMap(group => group.friends) ?? [];
        return walls().map((wall, index) => {
          const friend = friends.find(friend => friend.person.id === wall.authority);
          return { ...wall, name: wall.hosted ? messages.ownWall
            : wall.title || friend?.alias || friend?.person.name || messages.numberedWall(index + 1) };
        });
      },
      select: setPreferred,
      retry: () => retry(value => value + 1),
    }}
      share={wallAdmin() && peer.shares ? { open: button => {
        button.focus({ preventScroll: true });
        setFlow({ kind: "share" });
      } } : undefined}
      account={<SocialPanel peer={peer} expandable inviteSource={joinSource} hostShareConfig={shareConfig}
        shares={peer.shares && peer.inbox && {
          shares: shares().map(row => ({
            id: row.id, kind: row.kind, title: row.summary.key === "inbox-summary-share" ? t(row.summary.key, row.summary.values) : t("inbox-shares"),
            safe: row.actions.some(action => action.id === "open"), action: "open",
            receivedAt: row.createdAt, unread: row.state === "unread",
          })),
          onAction: (id, action) => {
            if (action === "dismiss") { void peer.shares?.dismiss(id); return; }
            void peer.inbox?.act(id, "open").then(result => {
              if (!result.ok || flow()) return;
              const invite = result.open?.find(link => link.target === "app" && wallInviteAuthority(link.url));
              if (invite) setFlow({ kind: "join", text: invite.url });
            }).catch(() => undefined);
          },
        }} />}
    />
    <dialog ref={element => { dialog = element; }} aria-label={flow()?.kind === "share" ? t("apps-invite-title", { app: wallAdmin()?.name ?? messages.appName }) : t("invite-join-title")}
      style={{ "inline-size": "min(100% - 2rem, 32rem)", padding: "0", background: "var(--hx-surface)", color: "var(--hx-text)", "border-color": "var(--hx-border)" }}
      onCancel={event => { event.preventDefault(); closeFlow(); }}>
      <Show when={flow()} keyed>{current => current.kind === "join"
        ? <JoinInvite source={joinSource} text={current.text} onClose={closeFlow} />
        : <Show when={inviteDirectory()}>{directory =>
          <AppInviteSheet app={wallAdmin()?.name ?? messages.appName} roles={["viewer"]} onClose={closeFlow}
            onCreate={draft => directory().onCreateInvite?.(WALL, draft) ?? Promise.resolve(undefined)}
            friends={snapshot.latest?.friends.groups.flatMap(group => group.friends)}
            friendIdentity={friend => {
              const parsed = parsePeerKey(friend.person.id);
              return parsed.ok ? parsed.peer_key : undefined;
            }}
            onSend={directory().onSendInvite && ((id, friend) => directory().onSendInvite!(WALL, id, friend))} />
        }</Show>
      }</Show>
    </dialog>
  </>;
}

const roles: readonly WallRole[] = ["viewer", "member", "admin"];
const role = roles.find(role => role === query.get("wall"));
if (role) {
  // an isolated role preview, with no peer or hosting capability.
  // held in a variable: the page tells wall sources apart by identity.
  const data = localWall(role);
  render(() => <WallApp data={data} />, root);
} else void start().then(bootstrap => {
  render(
    () => {
      const [preferred, setPreferred] = createSignal<string>();
      const joinSource = (peer: Peer | RemotePeer) => followWallInvite(createJoinInviteSource(peer, inviteResource), text => {
        const authority = wallInviteAuthority(text);
        if (authority) setPreferred(authority);
      });
      return <FirstRunFlow bootstrap={bootstrap} inviteSource={joinSource}>
        {peer => <Necropolis peer={peer} preferred={preferred} setPreferred={setPreferred} joinSource={joinSource(peer)} />}
      </FirstRunFlow>;
    },
    root,
  );
}).catch(error => {
  root.textContent = error instanceof Error ? error.message : String(error);
});
