import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { buildScenarioWorld, cast, expectScenarioPasses, parseScenario, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import friends from "../../../../rust/fixtures/scenarios/limits/friends-limit-reached.json?raw";
import groups from "../../../../rust/fixtures/scenarios/limits/groups-limit-reached.json?raw";
import groupMembers from "../../../../rust/fixtures/scenarios/limits/group-members-limit-reached.json?raw";
import pendingInvites from "../../../../rust/fixtures/scenarios/limits/pending-invites-limit-reached.json?raw";
import pendingRequests from "../../../../rust/fixtures/scenarios/limits/pending-requests-limit-drops-oldest.json?raw";
import tags from "../../../../rust/fixtures/scenarios/limits/tags-limit-reached.json?raw";
import tagsPerFriend from "../../../../rust/fixtures/scenarios/limits/tags-per-friend-limit-reached.json?raw";
import { storyTranslator } from "../../_support/pseudo";

type World = ReturnType<typeof buildScenarioWorld>;
function Panel(props: { world: World }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  return <SocialPanel peer={props.world.peers.nancy} open chat="off" />;
}

const meta = {
  title: "Scenarios/Panel/Limits",
  args: { fixture: "" },
  loaders: [async ({ args }) => {
    const scenario = parseScenario(JSON.parse(args.fixture));
    const world = buildScenarioWorld(scenario);
    expectScenarioPasses(await runScenario(scenario, world.env));
    return { world };
  }],
  render: (_, { loaded }) => <Panel world={loaded.world as World} />,
} satisfies Meta<{ fixture: string }>;
export default meta;
type Story = StoryObj<typeof meta>;

async function panel(context: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(context.globals.locale);
  const { userEvent } = context;
  const view = within(await within(context.canvasElement).findByRole("region", { name: t("panel-region", { name: "nancy" }) }));
  const open = async (name: string) => {
    const row = view.getAllByRole("listitem").find(item => within(item).queryByRole("button", { name }));
    await userEvent.click(row?.querySelector<HTMLElement>("[data-row-trigger]") ?? view.getByRole("button", { name }));
  };
  const inbox = () => userEvent.click(view.getByRole("tab", { name: label => label.startsWith(t("panel-inbox")) }));
  return { t, view, open, inbox };
}

export const Friends: Story = {
  args: { fixture: friends },
  play: async context => {
    const { t, view, open } = await panel(context);
    const notice = t("limits-friends", { max: 2 });
    await expect(view.getByText(notice)).toBeVisible();
    await open("sluggo");
    await context.userEvent.click(view.getByRole("button", { name: t("friends-detail-remove") }));
    await context.userEvent.click(view.getByRole("button", { name: t("friends-detail-remove-confirm") }));
    await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
  },
};

export const Groups: Story = {
  args: { fixture: groups },
  play: async context => {
    const { t, view, inbox, open } = await panel(context);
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
  },
};

export const GroupMembers: Story = {
  args: { fixture: groupMembers },
  play: async context => {
    const { t, view, open } = await panel(context);
    await open("garden club");
    const notice = t("limits-group-members", { max: 1 });
    await expect(view.getByText(notice)).toBeVisible();
    const { nancy } = (context.loaded.world as World).peers;
    const group = (await nancy.snapshot()).groups.owned[0]!;
    const result = await nancy.groups.removeMember(group.id, cast.sluggo.key);
    await expect(result.ok).toBe(true);
    await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
  },
};

export const PendingInvites: Story = {
  args: { fixture: pendingInvites },
  play: async context => {
    const { t, view, open } = await panel(context);
    await open("garden club");
    const notice = t("limits-pending-invites", { max: 1 });
    await expect(view.getByText(notice)).toBeVisible();
    const { peers, env } = context.loaded.world as World;
    const invitation = (await peers.sluggo.snapshot()).groups.invites[0]!;
    await expect((await peers.sluggo.groups.respondToInvite(invitation.id, "decline")).ok).toBe(true);
    await settleScenario(env);
    await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
  },
};

export const PendingRequests: Story = {
  args: { fixture: pendingRequests },
  play: async context => {
    const { t, view, inbox } = await panel(context);
    await inbox();
    const notice = t("limits-pending-requests", { max: 2 });
    await expect(view.getByText(notice)).toBeVisible();
    const { nancy } = (context.loaded.world as World).peers;
    const request = (await nancy.snapshot()).requests.incoming.find(item => item.status === "pending")!;
    await expect((await nancy.respondToRequest(request.id, "decline")).ok).toBe(true);
    await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
  },
};

export const TagsPerFriend: Story = {
  args: { fixture: tagsPerFriend },
  play: async context => {
    const { t, view, open } = await panel(context);
    await open("sluggo");
    const notice = t("limits-tags-per-friend", { max: 2 });
    await expect(view.getByText(notice)).toBeVisible();
    await expect(view.getByRole("button", { name: t("friends-detail-add-tag") })).toBeDisabled();
    await context.userEvent.click(view.getByRole("button", { name: t("friends-remove-tag-label", { tag: "family" }) }));
    await waitFor(() => expect(view.queryByText(notice)).not.toBeInTheDocument());
    await expect(view.getByRole("button", { name: t("friends-detail-add-tag") })).toBeEnabled();
  },
};

export const DistinctTags: Story = {
  args: { fixture: tags },
  play: async context => {
    const { t, view, open } = await panel(context);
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
  },
};
