import { render } from "solid-js/web";
import { createSignal, onCleanup } from "solid-js";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import { createRemoteBootstrap, openWebBootstrap, type Peer, type RemotePeer } from "@freqhole/haruspex/peer";
import { FirstRunFlow, SocialPanel } from "@freqhole/haruspex/solid/ui";
import { castSeed, createHttpChannel } from "@freqhole/haruspex/testing";
import { WallApp, type WallConnection } from "../../wall/app.tsx";
import {
  canJoinWall, connectWall, parseWallLink, requestWall, type WallPeer,
} from "../../wall/haruspex.ts";
import { castWallLink, wallLinkText } from "../../wall/link.ts";
import type { WallClient, WallRole } from "../../wall/client.ts";
import { localWall } from "../../wall/local.ts";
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

function Necropolis(props: { peer: Peer | RemotePeer }) {
  const peer = props.peer;
  const [wall, setWall] = createSignal(localStorage.getItem(wallKey) ?? undefined);
  const [castLink, setCastLink] = createSignal<string>();
  const [client, setClient] = createSignal<WallClient>();
  const [tried, setTried] = createSignal(localStorage.getItem(autoKey) !== null);
  void castWallLink().then(setCastLink);
  onCleanup(() => client()?.close());

  const open = async (joining: WallPeer, link: string) => {
    const parsed = parseWallLink(link);
    if (!parsed.ok) return;
    client()?.close();
    setClient(await connectWall(joining, parsed.peer_key));
  };
  if (canJoinWall(peer) && wall()) void open(peer, wall()!).catch(() => undefined);

  const connection: WallConnection | undefined = canJoinWall(peer) ? {
    get wall() { return wall(); },
    get castLink() { return castLink(); },
    get auto() { return !tried() && !wall(); },
    async connect(text) {
      localStorage.setItem(autoKey, "1");
      setTried(true);
      const link = wallLinkText(text);
      const parsed = parseWallLink(link);
      if (!parsed.ok) return { ok: false, reason: "invalid", detail: parsed.error };
      const result = await requestWall(peer, parsed.peer_key, messages.introduction);
      if (!result.ok) return result;
      localStorage.setItem(wallKey, parsed.peer_key);
      setWall(parsed.peer_key);
      await open(peer, parsed.peer_key);
      return result;
    },
    disconnect() {
      client()?.close();
      setClient(undefined);
      localStorage.removeItem(wallKey);
      setWall(undefined);
    },
  } : undefined;
  return <WallApp data={client()} connection={connection} account={<SocialPanel peer={peer} expandable />} />;
}

const roles: readonly WallRole[] = ["viewer", "member", "admin"];
const local = query.get("wall");
if (local !== null) {
  // a local preview of the page per role, without a peer: `?wall=viewer|member|admin`.
  const role = roles.find(role => role === local) ?? "admin";
  render(() => <WallApp data={localWall(role)} />, root);
} else void start().then(bootstrap => {
  render(
    () => (
      <FirstRunFlow bootstrap={bootstrap}>
        {peer => <Necropolis peer={peer} />}
      </FirstRunFlow>
    ),
    root,
  );
}).catch(error => {
  root.textContent = error instanceof Error ? error.message : String(error);
});
