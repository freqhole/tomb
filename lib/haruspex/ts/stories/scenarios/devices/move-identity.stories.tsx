import { FirstRun, IdentityMove } from "@freqhole/haruspex/solid/ui";
import { createSignal, Match, Show, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { laptopPane, moveSummary, phonePane } from "../../components/devices/fixtures";
import { firstRunFixtures } from "../../components/first-run/fixtures";

const meta = {
  title: "Scenarios/Devices/Offline first, link later",
  parameters: {
    docs: { description: { story: "with the laptop offline, start a fresh identity on nancy's phone. bring the laptop back, then review and consent on both sides. the record club role still needs its admin." } },
    haruspex: { flow: "F17", previewOnly: true, needs: ["peer.identityMove"], milestone: "DEV2" },
  },
  args: { onFirstRunAction: fn(), onNameChange: fn(), onReconnect: fn(), onMove: fn(), onPhoneDecision: fn(), onLaptopDecision: fn() },
  render: args => {
    const [step, setStep] = createSignal<"choice" | "fresh" | "review" | "waiting" | "linked" | "declined">("choice");
    const [laptopOnline, setLaptopOnline] = createSignal(false);
    const move = () => {
      const current = step();
      return current === "choice" || current === "fresh" ? undefined : current;
    };
    return (
      <Stage ariaLabel="two-sided consent for an identity link">
        <Pane name={laptopPane}>
          <Show when={laptopOnline()} fallback={
            <section class="hx-flow" aria-label="offline laptop">
              <p role="status">laptop is offline</p>
              <button type="button" class="hx-button hx-button--secondary" disabled={step() === "choice"}
                onClick={() => { args.onReconnect(); setLaptopOnline(true); }}>bring laptop back online</button>
            </section>
          }>
            <Show when={move()} fallback={<p>laptop online; ready to review a link request.</p>}>{status => (
              <IdentityMove model={{ ...moveSummary, side: "destination", status: status() === "review" ? "waiting" : status() === "waiting" ? "review" : status() }}
                onDecision={decision => { args.onLaptopDecision(decision); setStep(decision === "accept" ? "linked" : "declined"); }} />
            )}</Show>
          </Show>
        </Pane>
        <Pane name={phonePane}>
          <Switch>
            <Match when={step() === "choice"}>
              <FirstRun model={firstRunFixtures.choice} onNameChange={args.onNameChange}
                onAction={action => { args.onFirstRunAction(action); if (action === "create") setStep("fresh"); }} />
            </Match>
            <Match when={step() === "fresh"}>
              <section class="hx-flow" aria-label="fresh identity">
                <h2>your fresh identity is ready</h2>
                <p>you can use this identity while the laptop is offline. any instance role you receive stays with this identity until an admin approves the move.</p>
                <button type="button" class="hx-button hx-button--primary" disabled={!laptopOnline()}
                  onClick={() => { args.onMove(); setStep("review"); }}>link to an existing identity</button>
              </section>
            </Match>
            <Match when={move()}>{status => (
              <IdentityMove model={{ ...moveSummary, side: "source", status: status() }}
                onDecision={decision => { args.onPhoneDecision(decision); setStep(decision === "accept" ? "waiting" : "declined"); }} />
            )}</Match>
          </Switch>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<{
  onFirstRunAction: Parameters<typeof FirstRun>[0]["onAction"];
  onNameChange: Parameters<typeof FirstRun>[0]["onNameChange"];
  onReconnect: () => void;
  onMove: () => void;
  onPhoneDecision: Parameters<typeof IdentityMove>[0]["onDecision"];
  onLaptopDecision: Parameters<typeof IdentityMove>[0]["onDecision"];
}>;

export default meta;
export const StartFreshThenMove: StoryObj<typeof meta> = {};
