import { useT } from "@freqhole/haruspex/solid/ui";
import { createScenarioStepper, settleScenario, type DeclaredScenario } from "@freqhole/haruspex/testing";
import { createSignal, For, Show } from "solid-js";
import { people } from "../_data/cast";
import "./scenario-surface.css";

type Step = DeclaredScenario["steps"][number];

export function caption(t: ReturnType<typeof useT>, step: Step) {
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

/**
 * the stage strip: a collapsed row of the scenario's named steps, run on the story's own world.
 * shown by the preview decorator for any story with `parameters.haruspex.strip` (a scenario) whose loader returns a `world`.
 * each button is one action plus the settles and checks after it, so pressing them in order is the scenario the tests run.
 */
export function StageStrip(props: { scenario: DeclaredScenario; env: Parameters<typeof settleScenario>[0] }) {
  const t = useT();
  const steps = props.scenario.steps;
  const stepper = createScenarioStepper(props.scenario, props.env);
  const starts = steps.flatMap((step, index) => "expect" in step || "settle" in step ? [] : [index]);
  const [index, setIndex] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setIndex(stepper.index);
      setBusy(false);
    }
  };
  const runTo = (end: number) => run(async () => {
    while (stepper.index < end) {
      const result = await stepper.next();
      if (result && !result.ok) throw new Error(result.message ?? t("network-step-assertion"));
    }
  });
  return (
    <details class="sb-stage-strip sb-scenario-surface">
      <summary>{t("network-player")}</summary>
      <div class="sb-scenario-actions">
        <For each={starts}>{(start, scene) => (
          <button type="button" class="hx-button hx-button--secondary" disabled={busy() || Boolean(error()) || index() > start}
            onClick={() => void runTo(starts[scene() + 1] ?? steps.length)}>{caption(t, steps[start])}</button>
        )}</For>
        <For each={[60_000, 3_600_000, 86_400_000] as const}>{milliseconds => (
          <button type="button" class="hx-button hx-button--secondary" disabled={busy()}
            onClick={() => void run(async () => { props.env.clock.advance(milliseconds); await settleScenario(props.env); })}>
            {t(`network-jump-${milliseconds}`)}
          </button>
        )}</For>
      </div>
      <Show when={error()}>{message => <p role="alert">{t("network-failed", { error: message() })}</p>}</Show>
    </details>
  );
}
