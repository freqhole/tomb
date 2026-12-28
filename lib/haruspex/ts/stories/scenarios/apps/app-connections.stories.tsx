import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld, expectScenarioPasses, parseScenario, runScenario } from "@freqhole/haruspex/testing";
import { onCleanup, onMount } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

type World = ReturnType<typeof buildWorld>;
const ask = { peer: "nancy", do: "requestConsent", args: { app: "record club", reason: "to show your profile and keep your record club crates", scopes: { read: [{ kind: "dataset", name: "profile" }, { kind: "ext_namespace", namespace: "record_club" }], write: [{ kind: "ext_namespace", namespace: "record_club" }] } } };
// the consent steps of the shared `access/app-denied-then-read-only-then-revoked` fixture; its data reads need conformance seed data.
const scenario = parseScenario({
  name: "app-connections",
  cast: ["nancy"],
  steps: [
    ask,
    { peer: "nancy", expect: { access: { pendingApps: ["record club"] } } },
    { peer: "nancy", do: "answerConsent", args: { app: "record club", decision: "decline" } },
    ask,
    { peer: "nancy", do: "answerConsent", args: { app: "record club", decision: "read-only" } },
    { peer: "nancy", expect: { access: { pendingApps: [], grantedApps: ["record club"] } } },
    { peer: "nancy", do: "revokeConsent", args: { app: "record club" } },
    { peer: "nancy", expect: { access: { pendingApps: [], grantedApps: [] } } },
  ],
});

function AppStage(props: { world: World }) {
  const t = useT();
  let pane: HTMLDivElement | undefined;
  // the story is about this one screen, so it opens there and each step shows on it.
  onMount(() => void waitFor(() => {
    const scope = within(pane!);
    if (!scope.queryByRole("heading", { name: t("consent-connected-apps") })) scope.getByRole("button", { name: t("consent-connected-apps") }).click();
  }).catch(cause => console.error("could not open connected apps", cause)));
  onCleanup(() => void props.world.peers.nancy.close().catch(cause => console.error("could not close the app story peer", cause)));
  return (
    <Stage ariaLabel={t("consent-connected-apps")}>
      <Pane cast="nancy">
        <div ref={el => { pane = el; }} style={{ display: "contents" }}>
          <SocialPanel peer={props.world.peers.nancy} Flyout={Flyout} open route={{ tab: "settings" }} />
        </div>
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Scenarios/Apps/App connections",
  parameters: {
    haruspex: { flow: "F8", scenario },
    docs: { description: { story: "an app asks nancy to connect; she declines, it asks again, she grants read-only, then disconnects it. run the steps, or answer the request by hand." } },
  },
  loaders: [async () => ({ world: buildWorld(["nancy"]) })],
  render: (_args, { loaded }) => <AppStage world={loaded.world as World} />,
} satisfies Meta;

export default meta;

export const Live: StoryObj<typeof meta> = {
  play: autoplay(async ({ canvasElement, globals, loaded }) => {
    const t = storyTranslator(globals.locale);
    const world = loaded.world as World;
    const canvas = within(canvasElement);
    await canvas.findByRole("heading", { name: t("consent-connected-apps") });
    expectScenarioPasses(await runScenario({ ...scenario, steps: scenario.steps.slice(0, 2) }, world.env));
    const consent = await canvas.findByRole("region", { name: t("consent-region") });
    // the request is also a notification, counted on the notifications tab until it is answered.
    const notifications = canvas.getByRole("tab", { name: new RegExp(t("panel-inbox")) });
    await waitFor(() => expect(notifications).toHaveTextContent(/1/));
    await userEvent.click(within(consent).getByRole("button", { name: t("consent-read-only") }));
    await waitFor(() => expect(canvas.queryByRole("region", { name: t("consent-region") })).toBeNull());
    await waitFor(() => expect(notifications).not.toHaveTextContent(/1/));
    await expect(await canvas.findByText("record club")).toBeVisible();
    expectScenarioPasses(await runScenario({ ...scenario, steps: scenario.steps.slice(6) }, world.env));
    await waitFor(() => expect(canvas.queryByText("record club")).toBeNull());
  }),
};
