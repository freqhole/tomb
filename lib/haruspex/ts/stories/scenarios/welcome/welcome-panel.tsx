import { PanelToolbar, SocialPanel, Workspace, UiI18nProvider, useT } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { shareItems } from "../../components/inbox/fixtures";
import { buildWorld, cast, castKey, castWorld, startPersona, type SeededWorld } from "@freqhole/haruspex/testing";
import { createManagedSeal, createMemorySealStore, type ManagedSeal } from "@freqhole/haruspex/seal";
import { sha256 } from "@noble/hashes/sha256.js";
import { castNames, people, setNancyAvatar } from "../../_data/cast";
import { createSampleAppDirectory } from "../../_data/apps/sample-apps";
import { connectedApps } from "../../_stage/app-consent-example";
import { SecurityDevicesScenario } from "../devices/security-devices-scenario";
import { startStoryPersonas } from "../friends/scenario-world";
import { withSampleChatEvents } from "./sample-chat-events";
import "./welcome.css";

export async function createWelcomeDemoWorld() {
  const seals = new Map<keyof typeof cast, ManagedSeal>();
  const personas: ReturnType<typeof startPersona>[] = [];
  let world: SeededWorld | undefined;
  try {
    for (const name of castNames) {
      seals.set(name, await createManagedSeal({
        store: createMemorySealStore(), me: { seed: sha256(`haruspex-cast:${name}`), identity: cast[name].key },
      }));
    }
    const seed = castWorld.seeds.welcome;
    const fields = [...new Set(Object.values(seed.apps).flat())].map(app => `ext:${app}` as const);
    world = await buildWorld(castNames, {
      seed: "welcome",
      peerOptions: name => ({ profileDisclosure: { disclosure: [{ audience: "friend", fields }] }, chat: { seal: seals.get(name)! } }),
    });
    await setNancyAvatar(world.peers.nancy);
    const current = world;
    personas.push(...startStoryPersonas(current, Object.fromEntries(castNames.map(name => [
      name, name === "nancy" ? "manual" : "persona",
    ])), name => ({
        owner: cast.nancy.key,
        replyAfterMs: 1200,
        hostControls: {
          pause: () => current.network.setOnline(cast[name].key, false),
          resume: () => current.network.setOnline(cast[name].key, true),
        },
      })).values());
    // the sample world follows real time while shown, so persona pauses and delays play out.
    const tick = setInterval(() => current.clock.advance(250), 250);
    return {
      ...current,
      async close() {
        clearInterval(tick);
        try {
          await Promise.all(personas.map(persona => persona.close()));
        } finally {
          try {
            await Promise.all(Object.values(current.peers).map(peer => peer.close()));
          } finally {
            for (const seal of seals.values()) seal.free();
          }
        }
      },
    };
  } catch (error) {
    try {
      await Promise.all(personas.map(persona => persona.close()));
    } finally {
      try {
        if (world) await Promise.all(Object.values(world.peers).map(peer => peer.close()));
      } finally {
        for (const seal of seals.values()) seal.free();
      }
    }
    throw error;
  }
}

function WelcomeDemo(props: { world: Awaited<ReturnType<typeof createWelcomeDemoWorld>>; workspace?: boolean }) {
  const [apps, setApps] = createSignal(connectedApps);
  // the sample apps speak in the world's identity ids, like the rest of the panel.
  const person = (name: keyof typeof people) => ({ ...people[name], id: castKey(name) });
  const appDirectory = createSampleAppDirectory(person, castNames);
  const [shares, setShares] = createSignal(shareItems);
  const [deviceStatus, setDeviceStatus] = createSignal("");
  // the sample world runs on its own clock, so dates like "today" read from it.
  const translate = useT();
  const Panel = props.workspace ? Workspace : SocialPanel;
  const peer = withSampleChatEvents(props.world.peers.nancy, key => props.world.network.isOnline(key));
  return <UiI18nProvider translate={translate} now={() => props.world.env.clock.now()}>
    {/* inline, so the devices view is built inside the settings tab and hands it its back step. */}
    <Panel peer={peer} chat="tab" devices={<>
      <SecurityDevicesScenario onStatus={setDeviceStatus} />
      <Show when={deviceStatus()}><p role="status" class="sb-welcome__status">{deviceStatus()}</p></Show>
    </>}
    appDirectory={appDirectory}
    apps={{ apps: apps(), onRevoke: id => setApps(current => current.filter(app => app.id !== id)) }}
    shares={{ shares: shares(), onAction: (id, action) => {
      if (action === "dismiss") setShares(current => current.filter(share => share.id !== id));
      else setShares(current => current.map(share => share.id === id ? { ...share, unread: false } : share));
    }, onMarkAllRead: () => setShares(current => current.map(share => ({ ...share, unread: false }))) }} />
  </UiI18nProvider>;
}

/** the welcome sample in the popover panel, or in the responsive workspace when `workspace` is set. */
export function WelcomePanel(props: { workspace?: boolean; onReady?: (world: Awaited<ReturnType<typeof createWelcomeDemoWorld>>) => void }) {
  const [world, setWorld] = createSignal<Awaited<ReturnType<typeof createWelcomeDemoWorld>>>();
  const [error, setError] = createSignal<string>();
  let disposed = false;
  onMount(() => {
    void createWelcomeDemoWorld().then(async current => {
      if (disposed) await current.close();
      else {
        setWorld(current);
        props.onReady?.(current);
      }
    }).catch(cause => {
      console.error("could not prepare welcome sample", cause);
      if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
    });
  });
  onCleanup(() => {
    disposed = true;
    const current = world();
    if (current) void current.close().catch(cause => console.error("could not close welcome sample", cause));
  });
  return (
    <div class={props.workspace ? "sb-welcome sb-welcome--workspace" : "sb-welcome"}>
      <Show when={!error()} fallback={<p role="alert">{error()}</p>}>
        <Show when={world()} fallback={<div class="sb-welcome__preparing"><PanelToolbar presence="connecting" requestCount={0} /><p role="status">preparing nancy's sample</p></div>}>
          {current => <WelcomeDemo world={current()} workspace={props.workspace} />}
        </Show>
      </Show>
    </div>
  );
}
