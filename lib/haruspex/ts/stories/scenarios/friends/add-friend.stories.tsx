import { addFriendStage, addFriendStateFixtures as fixtures, cast } from "@freqhole/haruspex/testing";
import { storyTranslator } from "../../_support/pseudo";
import { AddFriendSheet, JoinInvite as JoinInviteScreen, SocialPanel, type AddFriendSheetProps } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { people } from "../../_data/cast";
import { FriendRequestCast } from "./friend-request-cast";
import { closeSocialScenarioWorld, createSocialScenarioWorld, type SocialScenarioWorld } from "./scenario-world";

type PaneName = keyof typeof addFriendStage;
type Callback = "onTabChange" | "onIntroductionChange" | "onPeerIdChange" | "onSend" | "onNextAction";
type AddFriendScenarioArgs = Record<PaneName, AddFriendSheetProps["model"]> & {
  [Key in Callback as `${PaneName}.${Key}`]: AddFriendSheetProps[Key];
};

function LiveFriendStage(props: { world: SocialScenarioWorld }) {
  const [status, setStatus] = createSignal("the sample is ready.");
  let panel: HTMLElement | undefined;
  let pending: Promise<void> | undefined;
  onCleanup(() => {
    void (pending ?? Promise.resolve()).then(() => closeSocialScenarioWorld(props.world))
      .catch(error => console.error("could not close friend scenario peers", error));
  });
  return (
    <Stage ariaLabel="live friend request">
      <Pane cast="nancy">
        <div ref={element => { panel = element; }}>
          <SocialPanel peer={props.world.peers.nancy} Flyout={Flyout} />
        </div>
        <FriendRequestCast world={props.world} panel={() => panel} mode="outgoing" onStatus={setStatus}
          onTask={task => { pending = task; }} />
        <p role="status">{status()}</p>
      </Pane>
    </Stage>
  );
}

function PreviewSheet(props: { args: AddFriendScenarioArgs; pane: PaneName }) {
  const pane = props.pane;
  const [draft, setDraft] = createSignal<Partial<AddFriendSheetProps["model"]>>({});
  const change = (patch: Partial<AddFriendSheetProps["model"]>) => setDraft(before => ({ ...before, ...patch }));
  const model = () => {
    const next = { ...props.args[pane], ...draft() };
    return next.state === "composing" && next.tab === "nearby"
      ? { ...next, person: undefined, peerId: "", status: "", detail: "demo only; nearby discovery isn't running." }
      : next;
  };
  return <AddFriendSheet model={model()} hideScanner
    ariaLabel={`add a friend for ${pane}`} navigationAriaLabel={`ways to add a friend for ${pane}`}
    onTabChange={tab => {
      props.args[`${pane}.onTabChange`]?.(tab);
      change({ tab });
    }}
    onIntroductionChange={introduction => {
      props.args[`${pane}.onIntroductionChange`]?.(introduction);
      change({ introduction });
    }}
    onPeerIdChange={peerId => {
      props.args[`${pane}.onPeerIdChange`]?.(peerId);
      change({ peerId });
    }}
    onSend={model().tab === "nearby" ? undefined : props.args[`${pane}.onSend`]}
    onNextAction={props.args[`${pane}.onNextAction`]} />;
}

const meta = {
  title: "Scenarios/Friends/Add a friend",
  parameters: {
    haruspex: { flow: "F2" },
    docs: { description: { story: "three fixture-driven panes. try the add methods in nancy's pane; nearby is a mock empty state with no network discovery." } },
  },
  args: {
    ...addFriendStage,
    sluggo: { ...addFriendStage.sluggo, person: people.nancy },
    fritzi: { ...addFriendStage.fritzi, person: people.nancy },
    "nancy.onTabChange": fn(),
    "nancy.onIntroductionChange": fn(),
    "nancy.onPeerIdChange": fn(),
    "nancy.onSend": fn(),
    "nancy.onNextAction": fn(),
    "sluggo.onTabChange": fn(),
    "sluggo.onIntroductionChange": fn(),
    "sluggo.onPeerIdChange": fn(),
    "sluggo.onSend": fn(),
    "sluggo.onNextAction": fn(),
    "fritzi.onTabChange": fn(),
    "fritzi.onIntroductionChange": fn(),
    "fritzi.onPeerIdChange": fn(),
    "fritzi.onSend": fn(),
    "fritzi.onNextAction": fn(),
  },
  render: args => (
    <Stage ariaLabel="friend request examples">
      <Pane cast="nancy"><PreviewSheet args={args} pane="nancy" /></Pane>
      <Pane cast="sluggo"><PreviewSheet args={args} pane="sluggo" /></Pane>
      <Pane cast="fritzi"><PreviewSheet args={args} pane="fritzi" /></Pane>
    </Stage>
  ),
} satisfies Meta<AddFriendScenarioArgs>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Static: Story = {
  name: "static stage",
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const composing = within(canvas.getByRole("region", { name: "add a friend for nancy" }));
    const nearby = composing.getByRole("button", { name: t("friends-add-nearby") });
    const link = composing.getByRole("button", { name: t("friends-add-link") });
    await userEvent.click(nearby);
    await expect(await composing.findByText("demo only; nearby discovery isn't running.")).toBeVisible();
    await expect(nearby).toHaveAttribute("aria-pressed", "true");
    await expect(getComputedStyle(nearby).borderBlockEndColor).not.toBe(getComputedStyle(link).borderBlockEndColor);
    await expect(composing.getByRole("button", { name: t("friends-add-send") })).toBeDisabled();
    await userEvent.click(composing.getByRole("button", { name: t("friends-add-id") }));
    await expect(await composing.findByRole("textbox", { name: t("friends-add-their-id") })).toBeEnabled();
    await userEvent.click(link);
    await expect(await composing.findByText(t("friends-add-link-hint"))).toBeVisible();
    const pending = within(canvas.getByRole("region", { name: "add a friend for sluggo" }));
    await expect(pending.getByRole("textbox", { name: t("friends-add-their-id") })).toHaveAttribute("readonly");
    await expect(pending.getByRole("textbox", { name: `${t("friends-add-introduction")} ${t("friends-add-optional")}` })).toHaveAttribute("readonly");
    await expect(pending.getByRole("button", { name: t("friends-add-send") })).toBeDisabled();

    const offline = within(canvas.getByRole("region", { name: "add a friend for fritzi" }));
    await expect(offline.getByRole("status")).toHaveTextContent("queued offline");
    await userEvent.click(offline.getByRole("button", { name: "retry" }));
    await expect(args["fritzi.onNextAction"]).toHaveBeenCalledTimes(1);
    await expect(args["fritzi.onNextAction"]).toHaveBeenCalledWith("retry");
    await expect(args["nancy.onNextAction"]).not.toHaveBeenCalled();
    await expect(args["sluggo.onNextAction"]).not.toHaveBeenCalled();
  },
};

export const Live: Story = {
  name: "interactive friend request",
  parameters: {
    haruspex: { flow: "F2", needs: [] },
    docs: { description: { story: "an interactive request between sample peers." } },
  },
  loaders: [async () => ({ world: await createSocialScenarioWorld("empty") })],
  render: (_args, { loaded }) => <LiveFriendStage world={loaded.world as SocialScenarioWorld} />,
};

export const LiveTest: Story = {
  ...Live,
  tags: ["!dev"],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole("button", { name: /^sluggo$/ })).toBeEnabled());
    await userEvent.click(canvas.getByRole("button", { name: /^sluggo$/ }));
    await expect(await canvas.findByRole("textbox", { name: /their ID/i })).toHaveValue(cast.sluggo.key);
    await expect(canvas.getByRole("textbox", { name: /introduction/i })).toHaveValue("hello sluggo, let's connect.");
    await userEvent.clear(canvas.getByRole("textbox", { name: /their ID/i }));
    await expect(canvas.getByRole("button", { name: /^sluggo$/ })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /^sluggo$/ }));
    await expect(canvas.getByRole("textbox", { name: /their ID/i })).toHaveValue(cast.sluggo.key);
    await userEvent.click(canvas.getByRole("button", { name: "send request to sluggo" }));
    await userEvent.click(await canvas.findByRole("button", { name: "sluggo accepts" }));
    await waitFor(() => expect(canvas.getByText("sluggo accepted nancy's request.")).toBeVisible());
    await expect(canvas.getByRole("button", { name: "sluggo accepted" })).toBeDisabled();
  },
};

export const Outcomes: Story = {
  name: "request outcomes",
  args: {
    nancy: fixtures.accepted,
    sluggo: { ...fixtures.declined, person: people.fritzi },
    fritzi: { ...fixtures.expired, person: people.nancy },
  },
  parameters: { haruspex: { flow: "F2" } },
};

export const JoinInvite: Story = {
  name: "join with an invite",
  parameters: {
    haruspex: { flow: "invite", needs: ["authority-backed invite inspection and redemption"] },
    docs: { description: { story: "a fake source previews an invitation; no authority or admission is connected." } },
  },
  render: () => <Stage ariaLabel="invite example"><Pane cast="nancy">
    <JoinInviteScreen onClose={() => {}} source={{
      inspect: async input => input.text === "sample invite"
        ? { authority: "example hub", resource: "wall", role: "viewer", join: async () => true }
        : null,
    }} />
  </Pane></Stage>,
  play: async ({ canvasElement, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("invite-join-input") }), "sample invite");
    await userEvent.click(canvas.getByRole("button", { name: t("invite-join-review") }));
    await expect(await canvas.findByText(t("invite-join-preview-resource", { resource: "wall" }))).toBeVisible();
    await expect(canvas.getByText(t("invite-join-preview-role", { role: "viewer" }))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("invite-join-confirm") }));
    await expect(await canvas.findByRole("status")).toHaveTextContent(t("invite-join-success"));
  },
};
