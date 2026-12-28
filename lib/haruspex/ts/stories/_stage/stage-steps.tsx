import { useT } from "@freqhole/haruspex/solid/ui";
import { createScenarioStepper, type DeclaredScenario } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import { addons } from "storybook/preview-api";
import { people } from "../_data/cast";

type Step = DeclaredScenario["steps"][number];

export function caption(t: ReturnType<typeof useT>, step: Step) {
  if ("do" in step) {
    const actor = people[step.peer].name;
    if (step.do === "addFriend" && typeof step.args?.to === "string") return t("network-step-send", { actor, target: step.args.to });
    if (step.do === "acceptRequest" && typeof step.args?.from === "string") return t("network-step-accept", { actor, source: step.args.from });
    const app = String(step.args?.app);
    if (step.do === "requestConsent") return t("network-step-app-request", { actor, app });
    if (step.do === "answerConsent") return t("network-step-app-answer", { actor, app, decision: String(step.args?.decision) });
    if (step.do === "revokeConsent") return t("network-step-app-revoke", { actor, app });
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
 * runs a story's scenario steps on its own world for the "story" tab (`.storybook/manager.ts`); renders nothing.
 * the preview decorator mounts it for any story with `parameters.haruspex.scenario` whose loader returns a `world`.
 * each row is one action plus the settles and checks after it, so picking them in order is the scenario the tests run.
 */
export function StageSteps(props: { storyId: string; scenario: DeclaredScenario; env: Parameters<typeof createScenarioStepper>[1] }) {
  if (!addons.hasChannel()) return null;
  const t = useT();
  const channel = addons.getChannel();
  const steps = props.scenario.steps;
  const stepper = createScenarioStepper(props.scenario, props.env);
  const starts = steps.flatMap((step, index) => "expect" in step || "settle" in step ? [] : [index]);
  let busy = false;
  let error: string | undefined;
  const publish = () => channel.emit("haruspex/steps", {
    storyId: props.storyId,
    busy,
    error: error && t("network-failed", { error }),
    steps: starts.map(start => ({ label: caption(t, steps[start]), done: stepper.index > start })),
  });
  const run = async (action: () => Promise<void>) => {
    busy = true;
    publish();
    try {
      await action();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
      publish();
    }
  };
  const onRun = (request: { storyId: string; step: number }) => {
    if (request.storyId !== props.storyId || busy || error) return;
    const end = starts[request.step + 1] ?? steps.length;
    void run(async () => {
      while (stepper.index < end) {
        const result = await stepper.next();
        if (result && !result.ok) throw new Error(result.message ?? t("network-step-assertion"));
      }
    });
  };
  channel.on("haruspex/run-step", onRun);
  channel.on("haruspex/steps-request", publish);
  onCleanup(() => {
    channel.off("haruspex/run-step", onRun);
    channel.off("haruspex/steps-request", publish);
  });
  publish();
  return null;
}
