import { createSignal, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import { closeSocialScenarioWorld, createSocialScenarioWorld, type SocialScenarioWorld } from "../friends/scenario-world";
import { GroupScenario } from "./group-scenario";

function GroupStage(props: { world: SocialScenarioWorld }) {
  const [status, setStatus] = createSignal("the sample is ready.");
  let pending: Promise<void> | undefined;
  onCleanup(() => {
    void (pending ?? Promise.resolve()).then(() => closeSocialScenarioWorld(props.world))
      .catch(error => console.error("could not close group scenario peers", error));
  });
  return (
    <Stage ariaLabel="group scenario">
      <Pane cast="nancy">
        <GroupScenario peer={props.world.peers.nancy} onStatus={setStatus} onBusy={() => {}}
          onTask={task => { pending = task; }} />
        <p role="status">{status()}</p>
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Scenarios/Groups/Group management",
  parameters: { haruspex: { flow: "F10" } },
  loaders: [async () => ({ world: await createSocialScenarioWorld("friends") })],
  render: (_args, { loaded }) => <GroupStage world={loaded.world as SocialScenarioWorld} />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const CreateAndInvite: Story = {};

export const CreateAndInviteTest: Story = {
  tags: ["!dev"],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.type(await canvas.findByRole("textbox", { name: "group name" }), "listening club");
    await userEvent.click(canvas.getByRole("button", { name: "create group" }));
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("sample group was created"));
    await userEvent.click(await canvas.findByRole("button", { name: /open .*listening club/i }));
    await userEvent.click(canvas.getByRole("button", { name: "invite someone" }));
    await userEvent.click(canvas.getByRole("button", { name: "send invite" }));
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("sluggo was invited"));
  },
};
