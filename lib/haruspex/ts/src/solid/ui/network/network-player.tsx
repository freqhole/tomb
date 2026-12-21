import { createSignal, For, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { NetworkMap } from "./network-map.jsx";
import { TraceTimeline } from "./trace-timeline.jsx";
import type { NetworkTraceView } from "./trace-view.js";

const jumps = [60_000, 3_600_000, 86_400_000] as const;

export function NetworkPlayer(props: {
  view: NetworkTraceView;
  clock: number;
  index: number;
  total: number;
  caption?: string;
  error?: string;
  busy: boolean;
  playing: boolean;
  onPlay: () => void;
  onPause: () => void;
  onStep: () => void;
  onReset: () => void;
  onAdvance: (milliseconds: number) => void;
}) {
  const t = useT();
  const [selectedItem, selectItem] = createSignal<string>();
  const select = (id: string) => selectItem(current => current === id ? undefined : id);
  const done = () => props.index >= props.total;
  const time = () => new Date(props.clock).toISOString();
  return (
    <section class="hx-network" aria-label={t("network-player")}>
      <h2>{t("network-player")}</h2>
      <div class="hx-flow__actions">
        <button name={props.playing ? "pause" : "play"} type="button" class="hx-button hx-button--primary"
          disabled={!props.playing && (props.busy || done() || Boolean(props.error))}
          onClick={() => props.playing ? props.onPause() : props.onPlay()}>{t(props.playing ? "network-pause" : "network-play")}</button>
        <button name="step" type="button" class="hx-button hx-button--secondary" disabled={props.playing || props.busy || done() || Boolean(props.error)}
          onClick={() => props.onStep()}>{t("network-step")}</button>
        <button name="reset" type="button" class="hx-button hx-button--secondary" disabled={props.busy}
          onClick={() => { selectItem(undefined); props.onReset(); }}>{t("network-reset")}</button>
      </div>
      <p role="status" data-step={props.index}>
        {t("network-progress", { index: props.index, total: props.total, caption: props.caption ?? t("network-ready") })}
      </p>
      <Show when={props.error}>{error => <p class="hx-network__error" role="alert">{t("network-failed", { error: error() })}</p>}</Show>
      <div class="hx-flow__actions" role="group" aria-label={t("network-clock")}>
        <time dateTime={time()}>{t("network-time", { date: time().slice(0, 10), time: time().slice(11, -1) })}</time>
        <For each={jumps}>{milliseconds => (
          <button type="button" class="hx-button hx-button--secondary" disabled={props.playing || props.busy || Boolean(props.error)}
            onClick={() => props.onAdvance(milliseconds)}>{t(`network-jump-${milliseconds}`)}</button>
        )}</For>
      </div>
      <div class="hx-network__grid">
        <NetworkMap view={props.view} selectedItem={selectedItem()} onSelectItem={select} />
        <TraceTimeline view={props.view} selectedItem={selectedItem()} onSelectItem={select} />
      </div>
    </section>
  );
}
