import { createSignal, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { GroupDetail } from "@freqhole/haruspex/solid/ui";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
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

export const CreateAndInvite: Story = {
  play: autoplay(async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.type(await canvas.findByRole("textbox", { name: "group name" }), "listening club");
    await userEvent.click(canvas.getByRole("button", { name: "create group" }));
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("sample group was created"));
    await userEvent.click(await canvas.findByRole("button", { name: /open .*listening club/i }));
    await userEvent.click(canvas.getByRole("button", { name: "invite someone" }));
    await userEvent.click(canvas.getByRole("button", { name: "send invite" }));
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("sluggo was invited"));
  }),
};

export const MemberRoster: Story = {
  parameters: {
    docs: { description: { story: "proposed chat group roster after acceptance: nancy sees every member, but has no management actions. the admin role in this fixture stands in for the founder until the panel supports the owner role." } },
  },
  loaders: [],
  render: () => {
    const [leaving, setLeaving] = createSignal(false);
    return (
      <Stage ariaLabel="group member preview">
        <Pane cast="nancy">
          <GroupDetail group={{
            id: "record-club", name: "record club", role: "member", leavePending: leaving(),
            members: [
              { person: people.irma, role: "admin", lifetime: { kind: "never" } },
              { person: people.nancy, role: "member", lifetime: { kind: "never" } },
              { person: people.sluggo, role: "member", lifetime: { kind: "never" } },
            ],
          }} onAction={action => setLeaving(action === "leave")} />
        </Pane>
      </Stage>
    );
  },
  play: autoplay(async ({ canvasElement, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const detail = within(within(canvasElement).getByRole("region", { name: t("groups-detail") }));
    await expect(detail.getByRole("list")).toHaveTextContent("irma");
    await expect(detail.getByRole("list")).toHaveTextContent("sluggo");
    await expect(detail.queryByRole("button", { name: t("groups-invite-someone") })).not.toBeInTheDocument();
    await expect(detail.queryByRole("button", { name: t("groups-remove-member", { name: "sluggo" }) })).not.toBeInTheDocument();
    await userEvent.click(detail.getByRole("button", { name: t("groups-leave") }));
    await expect(detail.getByRole("button", { name: t("groups-confirm-leave") })).toBeVisible();
    await userEvent.click(detail.getByRole("button", { name: t("groups-stay") }));
    await expect(detail.getByRole("list")).toHaveTextContent("sluggo");
  }),
};
