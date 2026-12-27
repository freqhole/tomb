import { FriendList, Loading, NetworkPlayer, RequestList, useT } from "@freqhole/haruspex/solid/ui";
import { buildScenarioWorld, cast, createScenarioStepper, settleScenario, type DeclaredScenario } from "@freqhole/haruspex/testing";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { closeSocialScenarioWorld, startStoryPersonas, type PersonaMode } from "../friends/scenario-world";

type Controls = Pick<Parameters<typeof NetworkPlayer>[0], "onPlay" | "onPause" | "onStep" | "onReset" | "onAdvance">;
type Step = DeclaredScenario["steps"][number];
type ReplayWorld = ReturnType<typeof buildScenarioWorld> & { personas: ReturnType<typeof startStoryPersonas> };

function caption(t: ReturnType<typeof useT>, step: Step) {
  if ("do" in step) {
    const actor = people[step.peer].name;
    if (step.do === "addFriend" && typeof step.args?.to === "string") return t("network-step-send", { actor, target: step.args.to });
    if (step.do === "acceptRequest" && typeof step.args?.from === "string") return t("network-step-accept", { actor, source: step.args.from });
    return t("network-step-command", { actor, command: step.do });
  }
  if ("expect" in step) return t("network-step-expect", { actor: people[step.peer].name });
  if ("offline" in step) return t("network-step-offline", { actor: people[step.offline].name });
  if ("online" in step) return t("network-step-online", { actor: people[step.online].name });
  if ("restart" in step) return t("network-step-restart", { actor: people[step.restart].name });
  if ("advance" in step) return t("network-step-advance", { duration: step.advance });
  return t("network-step-settle");
}

function PeerPane(props: { name: keyof typeof people; peer: ReplayWorld["peers"][keyof typeof people]; relay: boolean }) {
  const t = useT();
  const [revision, refresh] = createSignal(0);
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  onCleanup(props.peer.subscribe(() => refresh(value => value + 1)));
  return (
    <Pane cast={props.relay ? undefined : props.name} name={people[props.name].name}>
      <Show when={snapshot.error} fallback={
        <Show when={snapshot.latest} fallback={<Loading variant="skeleton" rows={3} />}>{view => (
          <><RequestList model={view().requests} /><FriendList model={view().friends} /></>
        )}</Show>
      }>{error => <p role="alert">{t("network-failed", { error: String(error()) })}</p>}</Show>
    </Pane>
  );
}

export function ReplayStage(props: { scenario: DeclaredScenario; controls: Controls; personaModes?: PersonaMode }) {
  const t = useT();
  const relays = createMemo(() => new Set(Object.values(props.scenario.peers ?? {}).flatMap(setup => setup?.relays ?? [])));
  const newWorld = (scenario: DeclaredScenario): ReplayWorld => {
    const world = buildScenarioWorld(scenario);
    try {
      return { ...world, personas: startStoryPersonas(world, props.personaModes ?? {}) };
    } catch (cause) {
      void closeSocialScenarioWorld(world).catch(error => console.error("could not close replay world", error));
      throw cause;
    }
  };
  const [world, setWorld] = createSignal(newWorld(props.scenario));
  const [revision, refresh] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const stepper = createMemo(() => createScenarioStepper(props.scenario, world().env));
  const index = createMemo(() => { revision(); return stepper().index; });
  const view = createMemo(() => {
    revision();
    const { network, orderedTrace, clock } = world();
    return {
      peers: props.scenario.cast.map(name => ({
        id: cast[name].key, name: people[name].name, online: network.isOnline(cast[name].key),
      })),
      events: [...orderedTrace],
      clock: clock.now(),
    };
  });

  const close = closeSocialScenarioWorld;
  onCleanup(() => { void close(world()).catch(error => console.error("could not close replay world", error)); });

  async function doAction(action: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      setPlaying(false);
      setError(String(cause));
    } finally {
      refresh(value => value + 1);
      setBusy(false);
    }
  }
  const step = () => doAction(async () => {
    const cursor = stepper();
    const result = await cursor.next();
    if (result && !result.ok) setError(result.message ?? t("network-step-assertion"));
    if (cursor.done || error()) setPlaying(false);
  });
  createEffect(() => {
    if (!playing() || busy()) return;
    const timer = setTimeout(() => { void step(); }, 550);
    onCleanup(() => clearTimeout(timer));
  });

  return (
    <Stage ariaLabel={t("network-stage")} controls={
      <NetworkPlayer view={view()} clock={view().clock} index={index()} total={props.scenario.steps.length}
        caption={index() > 0 ? caption(t, props.scenario.steps[index() - 1]) : undefined}
        error={error()} busy={busy()} playing={playing()}
        onPlay={() => { props.controls.onPlay(); setPlaying(true); }}
        onPause={() => { props.controls.onPause(); setPlaying(false); }}
        onStep={() => { props.controls.onStep(); void step(); }}
        onReset={() => {
          props.controls.onReset();
          setPlaying(false);
          void doAction(async () => { await close(world()); setWorld(newWorld(props.scenario)); setError(undefined); });
        }}
        onAdvance={milliseconds => {
          props.controls.onAdvance(milliseconds);
          void doAction(async () => { world().clock.advance(milliseconds); await settleScenario(world().env); });
        }} />
    }>
      <Show keyed when={world()}>{current => (
        <For each={props.scenario.cast}>{name => (
          <PeerPane name={name} peer={current.peers[name]} relay={relays().has(name) || Boolean(props.scenario.peers?.[name]?.alters)} />
        )}</For>
      )}</Show>
    </Stage>
  );
}
