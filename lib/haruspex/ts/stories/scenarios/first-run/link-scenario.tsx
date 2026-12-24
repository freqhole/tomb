import { createBootstrap, type BootstrapPorts } from "@freqhole/haruspex/peer/bootstrap";
import { DeviceLink, FirstRunFlow, SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { createBootstrapTestPorts } from "@freqhole/haruspex/testing";
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { Pane } from "../../_stage/stage";
import { setNancyAvatar } from "../../_data/cast";
import "../../_stage/scenario-surface.css";

type TestPorts = ReturnType<typeof createBootstrapTestPorts>;
type CastAddress = Parameters<typeof createBootstrapTestPorts>[0];
type TestMaterial = NonNullable<Awaited<ReturnType<TestPorts["ports"]["store"]["find"]>>>;
type TestPeer = Awaited<ReturnType<TestPorts["ports"]["start"]>>;
type TestDeviceLink = Extract<Awaited<ReturnType<TestPeer["devices"]["linkNewDevice"]>>, { ok: true }>["value"];
type FlowBootstrap = Parameters<typeof FirstRunFlow>[0]["bootstrap"];

export async function createExistingMaterial(): Promise<{ material: TestMaterial; peer: TestPeer; network: TestPorts["network"] }> {
  const existing = createBootstrapTestPorts("nancy");
  const bootstrap = createBootstrap(existing.ports as unknown as BootstrapPorts<CastAddress>);
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "nancy" });
  const state = bootstrap.state();
  const material = await existing.ports.store.find();
  if (state.phase !== "ready" || !material) throw new Error("could not create the existing identity");
  try {
    await setNancyAvatar(state.peer);
  } catch (error) {
    await state.peer.close();
    throw error;
  }
  return { material, peer: state.peer as unknown as TestPeer, network: existing.network };
}

export async function makeLinkScenario() {
  const { peer: existingPeer, network } = await createExistingMaterial();
  const { ports } = createBootstrapTestPorts("nancy.phone", { network });
  let generateCalls = 0;
  const generate = async () => {
    generateCalls++;
    return ports.generate();
  };
  const bootstrap = createBootstrap({ ...ports, generate } as unknown as BootstrapPorts<CastAddress>);
  return { bootstrap: bootstrap as unknown as FlowBootstrap, generateCalls: () => generateCalls, existingPeer };
}

function createExistingDeviceLink(peer: TestPeer) {
  const [link, setLink] = createSignal<TestDeviceLink>();
  const [words, setWords] = createSignal<readonly string[]>([]);
  const [phase, setPhase] = createSignal("");
  let disposed = false;
  createEffect(() => {
    const current = link();
    if (!current) return;
    const update = () => {
      setPhase(current.state().phase);
      setWords(current.words() ?? []);
    };
    update();
    onCleanup(current.subscribe(update));
  });
  onCleanup(() => {
    disposed = true;
    link()?.cancel();
    void peer.close().catch(error => console.error("could not close existing device", error));
  });
  const start = async (offer: string) => {
    const result = await peer.devices.linkNewDevice(offer);
    if (!result.ok) throw new Error(`existing device could not open the link: ${result.reason}`);
    if (disposed) result.value.cancel();
    else setLink(result.value);
  };
  const reset = () => {
    link()?.cancel();
    setLink(undefined);
    setPhase("");
    setWords([]);
  };
  return { link, words, phase, start, reset };
}

export function ExistingDevicePane(props: { peer: TestPeer }) {
  const t = useT();
  const [offer, setOffer] = createSignal("");
  const controls = createExistingDeviceLink(props.peer);
  const [error, setError] = createSignal<string>();
  return (
    <Pane name={t("first-run-story-existing-device")}>
      <section aria-label={t("first-run-story-existing-device")}>
        <label>
          {t("first-run-story-offer-label")}
          <input value={offer()} onInput={event => setOffer(event.currentTarget.value)} />
        </label>
        <button type="button" onClick={() => {
          void controls.start(offer()).catch(cause => setError(String(cause)));
        }}>{t("first-run-story-link-device")}</button>
        <Show when={error()}>{message => <p role="alert">{message()}</p>}</Show>
        <Show when={controls.link() && controls.phase() === "comparing_code"}>
          <DeviceLink model={{ status: "compare", words: controls.words() }}
            onRetry={() => controls.link()?.cancel()} onConfirm={accepted => controls.link()?.confirm(accepted)} />
        </Show>
        <Show when={controls.link() && controls.phase() !== "comparing_code"}>
          <p role="status">{t("devices-link-waiting")}</p>
        </Show>
      </section>
    </Pane>
  );
}

function LinkTourReady(props: {
  scenario: Awaited<ReturnType<typeof makeLinkScenario>>;
  actionsMount: HTMLElement;
  onStatus: (message: string) => void;
}) {
  const controls = createExistingDeviceLink(props.scenario.existingPeer);
  const [state, setState] = createSignal(props.scenario.bootstrap.state());
  const [busy, setBusy] = createSignal(false);
  const [confirmed, setConfirmed] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let disposed = false;
  const unsubscribe = props.scenario.bootstrap.subscribe(next => {
    if (disposed) {
      if (next.phase === "ready") {
        unsubscribe();
        if ("close" in next.peer && typeof next.peer.close === "function") {
          void next.peer.close().catch((error: unknown) => console.error("could not close linked device", error));
        }
      } else if (next.phase === "empty" || next.phase === "failed") unsubscribe();
      return;
    }
    setState(next);
    if (next.phase === "empty" || next.phase === "failed") {
      controls.reset();
      setConfirmed(false);
    }
    if (next.phase === "ready") props.onStatus("the sample identity is linked.");
  });
  onCleanup(() => {
    disposed = true;
    const state = props.scenario.bootstrap.state();
    if (state.phase === "ready" && "close" in state.peer && typeof state.peer.close === "function") {
      unsubscribe();
      void state.peer.close().catch((error: unknown) => console.error("could not close linked device", error));
    } else if (state.phase !== "linking" && state.phase !== "checking" && state.phase !== "creating") unsubscribe();
    void props.scenario.bootstrap.cancel().then(result => {
      if (!result.ok && result.reason !== "busy") console.error("could not cancel sample link", result);
    });
  });
  const offer = () => {
    const current = state();
    return current.phase === "linking" ? current.offer : undefined;
  };
  return (
    <>
      <div class="sb-scenario-surface sb-scenario-surface--padded">
        <FirstRunFlow bootstrap={props.scenario.bootstrap}>{peer => <SocialPanel peer={peer} />}</FirstRunFlow>
      </div>
      <Portal mount={props.actionsMount}>
        <div class="sb-tour__actions">
          <Show when={offer()?.text && !controls.link()}>
            <button type="button" class="hx-button hx-button--secondary" disabled={busy()} onClick={() => {
              const text = offer()?.text;
              if (!text) return;
              setBusy(true);
              void controls.start(text).then(() => {
                if (!disposed) props.onStatus("the existing device received the sample link.");
              }).catch(cause => {
                console.error("sample link failed", cause);
                if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
              }).finally(() => { if (!disposed) setBusy(false); });
            }}>send offer to existing device</button>
          </Show>
          <Show when={controls.phase() === "comparing_code" && !confirmed()}>
            <p>existing device words: <code>{controls.words().join(" ")}</code></p>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => {
              controls.link()?.confirm(true);
              setConfirmed(true);
              props.onStatus("the existing device confirmed its sample words.");
            }}>confirm on existing device</button>
          </Show>
        </div>
        <Show when={error()}>{message => <p role="alert">{message()}</p>}</Show>
      </Portal>
    </>
  );
}

export function LinkTourScenario(props: { actionsMount: HTMLElement; onStatus: (message: string) => void }) {
  const [scenario, setScenario] = createSignal<Awaited<ReturnType<typeof makeLinkScenario>>>();
  const [error, setError] = createSignal<string>();
  let disposed = false;
  onMount(() => {
    void makeLinkScenario().then(async current => {
      if (disposed) await current.existingPeer.close();
      else setScenario(current);
    }).catch(cause => {
      console.error("could not prepare sample link", cause);
      if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
    });
  });
  onCleanup(() => { disposed = true; });
  return <Show when={scenario()} fallback={<Show when={error()} fallback={<p role="status">preparing the sample link</p>}>
    {message => <p role="alert">{message()}</p>}
  </Show>}>{current => <LinkTourReady scenario={current()} actionsMount={props.actionsMount} onStatus={props.onStatus} />}</Show>;
}
