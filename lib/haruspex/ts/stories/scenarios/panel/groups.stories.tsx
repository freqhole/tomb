import { buildWorld, cast, settleScenario } from "@freqhole/haruspex/testing";
import type { Peer } from "@freqhole/haruspex/peer";
import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within, waitFor } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

type State = "empty" | "owned" | "member" | "invited" | "error";
type World = ReturnType<typeof buildWorld>;

async function addSluggoAsFriend(world: World) {
  const request = await world.peers.nancy.addFriend(cast.sluggo.key);
  if (!request.ok) throw new Error(`could not add sluggo: ${request.reason}`);
  await settleScenario(world.env);
  const incoming = (await world.peers.sluggo.snapshot()).requests.incoming
    .find(item => item.person.id === cast.nancy.key && item.status === "pending");
  if (!incoming) throw new Error("sluggo did not receive the friend request");
  const accepted = await world.peers.sluggo.respondToRequest(incoming.id, "accept");
  if (!accepted.ok) throw new Error(`could not accept nancy: ${accepted.reason}`);
  await settleScenario(world.env);
}

async function prepareWorld(state: State) {
  const world = buildWorld(["nancy", "sluggo"]);
  if (state === "empty") return world;
  await addSluggoAsFriend(world);
  if (state === "member" || state === "invited") {
    const group = await world.peers.sluggo.groups.create("record club");
    if (!group.ok) throw new Error(`could not create the sample group: ${group.detail}`);
    const invitation = await world.peers.sluggo.groups.invite(group.value, cast.nancy.key);
    if (!invitation.ok) throw new Error(`could not invite nancy: ${invitation.detail}`);
    await settleScenario(world.env);
    if (state === "member") {
      const received = (await world.peers.nancy.snapshot()).groups.invites.find(item => item.group.id === group.value);
      if (!received) throw new Error("nancy did not receive the sample invitation");
      const joined = await world.peers.nancy.groups.respondToInvite(received.id, "accept");
      if (!joined.ok) throw new Error(`could not join the sample group: ${joined.detail}`);
      await settleScenario(world.env);
    }
    return world;
  }
  const group = await world.peers.nancy.groups.create("record club");
  if (!group.ok) throw new Error(`could not create the sample group: ${group.detail}`);
  if (state === "owned") {
    const invitation = await world.peers.nancy.groups.invite(group.value, cast.sluggo.key);
    if (!invitation.ok) throw new Error(`could not invite sluggo: ${invitation.detail}`);
    await settleScenario(world.env);
    const received = (await world.peers.sluggo.snapshot()).groups.invites.find(item => item.group.id === group.value);
    if (!received) throw new Error("sluggo did not receive the sample invitation");
    const joined = await world.peers.sluggo.groups.respondToInvite(received.id, "accept");
    if (!joined.ok) throw new Error(`could not join the sample group: ${joined.detail}`);
    await settleScenario(world.env);
  }
  return world;
}

function offlineInvite(peer: Peer): Peer {
  return new Proxy(peer, {
    get(target, key) {
      if (key === "groups") {
        return new Proxy(target.groups, {
          get(groups, operation) {
            if (operation === "invite") return async () => ({ ok: false, reason: "unreachable", detail: "offline" });
            const value = Reflect.get(groups, operation, groups);
            return typeof value === "function" ? value.bind(groups) : value;
          },
        });
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function GroupsExample(props: { state: State; world: World }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  const peer = props.state === "error" ? offlineInvite(props.world.peers.nancy) : props.world.peers.nancy;
  return <SocialPanel peer={peer} open />;
}

const meta = {
  title: "Scenarios/Panel/Groups",
  parameters: {
    haruspex: { flow: "panel", needs: [] },
    docs: { description: { story: "group views shown inside the friends panel tab." } },
  },
  loaders: [async ({ args }) => ({ world: await prepareWorld(args.state) })],
  render: (_args, { args, loaded }) => <GroupsExample state={args.state} world={loaded.world as World} />,
} satisfies Meta<{ state: State }>;

export default meta;
type Story = StoryObj<typeof meta>;

async function groupsView(context: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(context.globals.locale);
  const panel = await within(context.canvasElement).findByRole("region", { name: t("panel-region", { name: "nancy" }) });
  const friends = within(panel).getByRole("tabpanel", { name: t("friends-list-title") });
  await context.userEvent.click(within(friends).getByRole("radio", { name: t("friends-view-groups") }));
  return { t, groups: within(friends) };
}

export const Empty: Story = {
  args: { state: "empty" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await expect(groups.getAllByText(t("groups-empty"))).toHaveLength(2);
    await expect(groups.getByRole("button", { name: t("groups-create") })).toBeVisible();
    const picker = groups.getByRole("button", { name: t("profile-accent") });
    picker.parentElement?.style.setProperty("--hx-avatar-blue", "rgb(10, 20, 30)");
    await context.userEvent.click(picker);
    await context.userEvent.click(groups.getByRole("radio", { name: t("profile-accent-blue") }));
    await context.userEvent.type(groups.getByRole("textbox", { name: t("groups-name") }), "color group");
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-create") }));
    await waitFor(async () => expect((await (context.loaded.world as World).peers.nancy.snapshot()).groups.owned
      .find(group => group.name === "color group")?.accent).toBe(0x0a141e));
  },
};

export const Owned: Story = {
  args: { state: "owned" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-open-group", { name: "record club" }) }));
    await expect(within(groups.getByRole("region", { name: t("groups-detail") })).getByText("sluggo")).toBeVisible();
    await expect(groups.getByRole("button", { name: t("groups-rename") })).toBeVisible();
    await expect(groups.getByRole("button", { name: t("groups-delete") })).toBeVisible();
  },
};

export const Member: Story = {
  args: { state: "member" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-open-group", { name: "record club" }) }));
    await expect(groups.getByText(t("groups-owner", { name: "sluggo" }))).toBeVisible();
    await expect(groups.queryByRole("heading", { name: t("groups-members") })).toBeNull();
    await expect(groups.getByRole("button", { name: t("groups-leave") })).toBeVisible();
  },
};

export const Invited: Story = {
  args: { state: "invited" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await expect(groups.getByRole("button", { name: t("groups-invitation-accept") })).toBeVisible();
    await expect(groups.getByRole("button", { name: t("groups-invitation-decline") })).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-invitation-accept") }));
    await waitFor(async () => expect((await (context.loaded.world as World).peers.nancy.snapshot()).groups.memberOf
      .some(group => group.name === "record club")).toBe(true));
  },
};

export const ErrorState: Story = {
  name: "Error",
  args: { state: "error" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-open-group", { name: "record club" }) }));
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-invite-someone") }));
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-send-invite") }));
    await expect(groups.getByRole("alert")).toHaveTextContent(t("groups-invite-unreachable"));
    await expect(groups.getByRole("button", { name: t("groups-invite-retry") })).toBeVisible();
  },
};
