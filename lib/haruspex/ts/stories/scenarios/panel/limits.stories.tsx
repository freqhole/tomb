import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { buildScenarioWorld, cast, expectScenarioPasses, parseScenario, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import { createResource, onCleanup, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import friends from "../../../../rust/fixtures/scenarios/limits/friends-limit-reached.json?raw";
import groups from "../../../../rust/fixtures/scenarios/limits/groups-limit-reached.json?raw";
import groupMembers from "../../../../rust/fixtures/scenarios/limits/group-members-limit-reached.json?raw";
import pendingInvites from "../../../../rust/fixtures/scenarios/limits/pending-invites-limit-reached.json?raw";
import pendingRequests from "../../../../rust/fixtures/scenarios/limits/pending-requests-limit-drops-oldest.json?raw";
import tags from "../../../../rust/fixtures/scenarios/limits/tags-limit-reached.json?raw";
import tagsPerFriend from "../../../../rust/fixtures/scenarios/limits/tags-per-friend-limit-reached.json?raw";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

type World = ReturnType<typeof buildScenarioWorld>;
function Panel(props: { world: World }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  return <SocialPanel peer={props.world.peers.nancy} open chat="off" />;
}

// each state runs its own fixture; a play waits for the world here, keyed by state name.
const worlds = new Map<string, Promise<World>>();

async function runFixture(fixture: string) {
  const scenario = parseScenario(JSON.parse(fixture));
  const world = buildScenarioWorld(scenario);
  expectScenarioPasses(await runScenario(scenario, world.env));
  return world;
}

function LimitState(props: { name: string; fixture: string }) {
  const ready = runFixture(props.fixture);
  worlds.set(props.name, ready);
  const [world] = createResource(() => ready);
  return <Show when={world()}>{built => <Panel world={built()} />}</Show>;
}

type LimitArgs = { name: string; fixture: string };

const meta = {
  title: "Scenarios/Panel/Limits",
} satisfies Meta<LimitArgs>;
export default meta;
type Story = StoryObj<LimitArgs & { state?: keyof typeof states }>;

async function panel(context: Parameters<NonNullable<Story["play"]>>[0], name: keyof typeof states) {
  const t = storyTranslator(context.globals.locale);
  const { userEvent } = context;
  const world = await worlds.get(name)!;
  const view = within(await inState(context.canvasElement, name).findByRole("region", { name: t("panel-region", { name: "nancy" }) }));
  const open = async (name: string) => {
    const row = view.getAllByRole("listitem").find(item => within(item).queryByRole("button", { name }));
    await userEvent.click(row?.querySelector<HTMLElement>("[data-row-trigger]") ?? view.getByRole("button", { name }));
  };
  const inbox = () => userEvent.click(view.getByRole("tab", { name: label => label.startsWith(t("panel-inbox")) }));
  return { t, world, view, open, inbox };
}

const states = {
  friends: { caption: "the friends limit is reached; removing a friend clears the notice.", args: { name: "friends", fixture: friends } },
  groups: { caption: "the groups limit shows on the friends and inbox tabs; deleting a group clears it.", args: { name: "groups", fixture: groups } },
  "group members": { caption: "a group is full; removing a member clears the notice.", args: { name: "group members", fixture: groupMembers } },
  "pending invites": { caption: "a group has too many pending invites; a declined invite clears the notice.", args: { name: "pending invites", fixture: pendingInvites } },
  "pending requests": { caption: "the inbox drops the oldest request past the limit; declining one clears the notice.", args: { name: "pending requests", fixture: pendingRequests } },
  "tags per friend": { caption: "a friend has the most tags; removing one enables add tag again.", args: { name: "tags per friend", fixture: tagsPerFriend } },
  "distinct tags": { caption: "no new tag names past the limit, but existing tags can still be added.", args: { name: "distinct tags", fixture: tags } },
};

export const States: Story = {
  ...statesStory(states, (args: LimitArgs) => <LimitState {...args} />),
  play: autoplay(async context => {
    await context.step("friends", async () => {
      const { t, view, open } = await panel(context, "friends");
      const notice = t("limits-friends", { max: 2 });
      await expect(view.getByText(notice)).toBeVisible();
      await open("sluggo");
      await context.userEvent.click(view.getByRole("button", { name: t("friends-detail-remove") }));
      await context.userEvent.click(view.getByRole("button", { name: t("friends-detail-remove-confirm") }));
      await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
    });
    await context.step("groups", async () => {
      const { t, view, inbox, open } = await panel(context, "groups");
      const notice = t("limits-groups", { max: 1 });
      await expect(view.getByText(notice)).toBeVisible();
      await inbox();
      await expect(view.getByText(notice)).toBeVisible();
      await context.userEvent.click(view.getByRole("tab", { name: t("friends-list-title") }));
      await open("garden club");
      await context.userEvent.click(view.getByRole("button", { name: t("groups-delete") }));
      await context.userEvent.click(view.getByRole("button", { name: t("groups-delete-confirm") }));
      await view.findByRole("button", { name: t("friends-add-actions") });
      await expect(view.queryByText(notice)).not.toBeInTheDocument();
    });
    await context.step("group members", async () => {
      const { t, world, view, open } = await panel(context, "group members");
      await open("garden club");
      const notice = t("limits-group-members", { max: 1 });
      await expect(view.getByText(notice)).toBeVisible();
      const { nancy } = world.peers;
      const group = (await nancy.snapshot()).groups.owned[0]!;
      const result = await nancy.groups.removeMember(group.id, cast.sluggo.key);
      await expect(result.ok).toBe(true);
      await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
    });
    await context.step("pending invites", async () => {
      const { t, world, view, open } = await panel(context, "pending invites");
      await open("garden club");
      const notice = t("limits-pending-invites", { max: 1 });
      await expect(view.getByText(notice)).toBeVisible();
      const { peers, env } = world;
      const invitation = (await peers.sluggo.snapshot()).groups.invites[0]!;
      await expect((await peers.sluggo.groups.respondToInvite(invitation.id, "decline")).ok).toBe(true);
      await settleScenario(env);
      await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
    });
    await context.step("pending requests", async () => {
      const { t, world, view, inbox } = await panel(context, "pending requests");
      await inbox();
      const notice = t("limits-pending-requests", { max: 2 });
      await expect(view.getByText(notice)).toBeVisible();
      const { nancy } = world.peers;
      const request = (await nancy.snapshot()).requests.incoming.find(item => item.status === "pending")!;
      await expect((await nancy.respondToRequest(request.id, "decline")).ok).toBe(true);
      await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
    });
    await context.step("tags per friend", async () => {
      const { t, view, open } = await panel(context, "tags per friend");
      await open("sluggo");
      const notice = t("limits-tags-per-friend", { max: 2 });
      await expect(view.getByText(notice)).toBeVisible();
      await expect(view.getByRole("button", { name: t("friends-detail-add-tag") })).toBeDisabled();
      await context.userEvent.click(view.getByRole("button", { name: t("friends-remove-tag-label", { tag: "family" }) }));
      await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
      await expect(view.getByRole("button", { name: t("friends-detail-add-tag") })).toBeEnabled();
    });
    await context.step("distinct tags", async () => {
      const { t, view, open } = await panel(context, "distinct tags");
      await open("fritzi");
      await expect(view.getByText(t("limits-tags", { max: 2 }))).toBeVisible();
      await context.userEvent.click(view.getByRole("button", { name: t("friends-detail-add-tag") }));
      const body = within(context.canvasElement.ownerDocument.body);
      const input = view.getByRole("combobox", { name: t("friends-detail-add-tag") });
      await context.userEvent.type(input, "new tag");
      await expect(body.queryByRole("option", { name: t("friends-detail-create-tag", { tag: "new tag" }) })).not.toBeInTheDocument();
      await context.userEvent.clear(input);
      await context.userEvent.type(input, "family");
      await context.userEvent.click(await body.findByRole("option", { name: "family" }));
      await expect(await view.findByRole("button", { name: t("friends-remove-tag-label", { tag: "family" }) })).toBeVisible();
    });
  }),
};
