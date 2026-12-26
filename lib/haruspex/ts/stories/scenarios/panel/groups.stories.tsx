import { buildScenarioWorld, buildWorld, cast, expectScenarioPasses, parseScenario, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import type { Peer } from "@freqhole/haruspex/peer";
import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within, waitFor } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import legacyGroup from "../../../../rust/fixtures/scenarios/groups/group-card-from-older-owner.json?raw";

type State = "empty" | "owned" | "member" | "invited" | "error" | "legacy";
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
  if (state === "legacy") {
    const scenario = parseScenario(JSON.parse(legacyGroup));
    const world = buildScenarioWorld(scenario);
    expectScenarioPasses(await runScenario(scenario, world.env));
    return world;
  }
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

function GroupsExample(props: { state: State; world: World; separate?: boolean }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  const peer = props.state === "error" ? offlineInvite(props.world.peers.nancy)
    : props.world.peers[props.state === "legacy" ? "sluggo" : "nancy"];
  return <SocialPanel peer={peer} open chat="off" groups={props.separate ? "tab" : "mixed"} />;
}

const meta = {
  title: "Scenarios/Panel/Groups",
  parameters: {
    haruspex: { flow: "panel", needs: [] },
    docs: { description: { story: "group views shown inside the friends panel tab." } },
  },
  loaders: [async ({ args }) => ({ world: await prepareWorld(args.state) })],
  render: (_args, { args, loaded }) => <GroupsExample state={args.state} world={loaded.world as World} separate={args.separate} />,
} satisfies Meta<{ state: State; separate?: boolean }>;

export default meta;
type Story = StoryObj<typeof meta>;

async function groupsView(context: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(context.globals.locale);
  const panel = await within(context.canvasElement).findByRole("region", { name: t("panel-region", { name: "nancy" }) });
  const friends = within(panel).getByRole("tabpanel", { name: t("friends-list-title") });
  return { t, groups: within(friends) };
}

export const PeopleMenus: Story = {
  args: { state: "owned" },
  play: async context => {
    const { t, groups: friends } = await groupsView(context);
    const { userEvent, canvasElement } = context;
    const body = within(canvasElement.ownerDocument.body);
    const world = context.loaded.world as World;
    const nancy = world.peers.nancy;
    const friendRow = () => canvasElement.querySelector<HTMLElement>(".hx-people-row--friend")!;
    const touch = within(friendRow()).getByRole("button", {
      name: "sluggo", expanded: false,
    });
    const rowTrigger = (row: HTMLElement) => row.querySelector<HTMLElement>("[data-row-trigger]")!;
    const menu = () => body.findByRole("menu");
    const useItem = async (label: string) => userEvent.click(within(await menu()).getByRole("menuitem", { name: label }));

    await userEvent.hover(touch);
    await expect(await body.findByRole("region", { name: "sluggo" })).toHaveTextContent("record club");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(touch, "after dismissing the hover card").toHaveAttribute("aria-expanded", "false"));

    const rect = touch.getBoundingClientRect();
    const event = (type: string) => new PointerEvent(type, {
      pointerType: "touch", pointerId: 7, isPrimary: true, bubbles: true, detail: type === "click" ? 1 : 0,
      clientX: rect.x + 10, clientY: rect.y + 10,
    });
    const tap = () => ["pointerdown", "pointerup", "click"].forEach(type => touch.dispatchEvent(event(type)));
    tap();
    await expect(touch, "after a short tap").toHaveAttribute("aria-expanded", "true");
    tap();
    await expect(touch, "after tapping again").toHaveAttribute("aria-expanded", "false");
    touch.dispatchEvent(event("pointerdown"));
    await expect(await body.findByRole("menu", {}, { timeout: 1600 })).toBeVisible();
    touch.dispatchEvent(event("pointerup"));
    touch.dispatchEvent(event("click"));
    await expect(touch, "after a long press").toHaveAttribute("aria-expanded", "false");
    await userEvent.keyboard("{Escape}");

    const listItem = friendRow().closest<HTMLElement>('[role="listitem"]')!;
    listItem.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await useItem(t("chat-friend-alias"));
    const alias = friends.getByRole("textbox", { name: t("friends-detail-alias") });
    await waitFor(() => expect(alias).toHaveFocus());
    await userEvent.type(alias, "dj sluggo");
    await userEvent.click(friends.getByRole("button", { name: t("friends-detail-save") }));
    await waitFor(async () => expect((await nancy.snapshot()).friends.groups
      .flatMap(group => group.friends).find(friend => friend.person.id === cast.sluggo.key)?.alias).toBe("dj sluggo"));
    await userEvent.click(friends.getByRole("button", { name: t("friends-detail-back") }));

    const created = await nancy.groups.create("new club");
    if (!created.ok) throw new Error("could not create the second sample group");
    await friends.findByRole("button", { name: "new club" });
    await userEvent.pointer({ keys: "[MouseRight]", target: rowTrigger(friendRow()) });
    await waitFor(() => expect(body.getByRole("menuitem", { name: t("friends-menu-group") })).not.toHaveAttribute("aria-disabled", "true"));
    await useItem(t("friends-menu-group"));
    await userEvent.click(await friends.findByRole("button", { name: "new club" }));
    await waitFor(async () => expect((await nancy.snapshot()).groups.owned
      .find(group => group.id === created.value)?.pendingInvites[0]?.person.id).toBe(cast.sluggo.key));

    await friends.findByRole("button", { name: "record club" });
    const groupRow = Array.from(canvasElement.querySelectorAll<HTMLElement>(".hx-people-row--group"))
      .find(row => row.textContent?.includes("record club"))!;
    await userEvent.pointer({ keys: "[MouseRight]", target: rowTrigger(groupRow) });
    await useItem(t("groups-rename"));
    const name = friends.getByRole("textbox", { name: t("groups-name") });
    await userEvent.clear(name);
    await userEvent.type(name, "listening room");
    await userEvent.click(friends.getByRole("button", { name: t("groups-rename-save") }));
    await waitFor(async () => expect((await nancy.snapshot()).groups.owned.some(group => group.name === "listening room")).toBe(true));
    await friends.findByRole("heading", { name: "listening room" });
    const memberRef = friends.getByRole("button", { name: "sluggo" });
    await userEvent.hover(memberRef);
    await expect(await body.findByRole("region", { name: "sluggo" })).toHaveTextContent("listening room");
    await userEvent.click(body.getByRole("region", { name: "sluggo" }).querySelector<HTMLElement>("[data-person-summary]")!);
    await expect(friends.getByRole("button", { name: t("friends-detail-edit-alias") })).toBeVisible();
    await expect(friends.getByText(t("friends-detail-shared-groups"))).toBeVisible();
    await expect(friends.getByText("listening room", { selector: ".hx-friend-detail__chip" })).toBeVisible();
    await userEvent.click(friends.getByRole("button", { name: t("friends-detail-edit-alias") }));
    await userEvent.clear(friends.getByRole("textbox", { name: t("friends-detail-alias") }));
    await userEvent.click(friends.getByRole("button", { name: t("friends-detail-save") }));
    await expect(await friends.findByRole("button", { name: t("friends-detail-add-alias") })).toBeVisible();
    await userEvent.click(friends.getByRole("button", { name: t("chat-friend-block") }));
    await waitFor(async () => expect((await nancy.snapshot()).blocked.map(person => person.id)).toContain(cast.sluggo.key));
  },
};

export const Empty: Story = {
  args: { state: "empty" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    // with nobody yet, the search row is gone and the empty state carries the add actions.
    await expect(groups.queryByRole("searchbox")).not.toBeInTheDocument();
    await expect(groups.queryByRole("group", { name: t("friends-list-filters") })).not.toBeInTheDocument();
    await expect(groups.queryByRole("button", { name: t("friends-add-actions") })).not.toBeInTheDocument();
    await expect(groups.getByRole("button", { name: t("friends-list-empty-add") })).toBeVisible();
    await expect(groups.getByRole("button", { name: t("friends-add-scan") })).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-new") }));
    await expect(groups.getByRole("button", { name: t("groups-create") })).toBeDisabled();
    const picker = groups.getByRole("button", { name: t("profile-accent") });
    picker.parentElement?.style.setProperty("--hx-avatar-blue", "rgb(10, 20, 30)");
    await context.userEvent.click(picker);
    await context.userEvent.click(groups.getByRole("radio", { name: t("profile-accent-blue") }));
    await context.userEvent.type(groups.getByRole("textbox", { name: t("groups-name") }), "color group");
    const image = context.canvasElement.ownerDocument.createElement("canvas");
    const png = await new Promise<Blob>(resolve => image.toBlob(blob => resolve(blob!)));
    await context.userEvent.upload(groups.getByLabelText(t("profile-avatar-choose")), new File([png], "group.png", { type: "image/png" }));
    await expect(await groups.findByRole("img", { name: t("profile-avatar-preview", { name: "color group" }) })).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-create") }));
    const { nancy } = (context.loaded.world as World).peers;
    const current = async () => (await nancy.snapshot()).groups.owned.find(group => group.name === "color group");
    await waitFor(async () => expect(await current()).toMatchObject({ accent: 0x0a141e, avatar: expect.stringMatching(/^data:image\/png/u) }));
    await context.userEvent.click(await groups.findByRole("button", { name: "color group" }));
    const detail = within(groups.getByRole("region", { name: t("groups-detail") }));
    await expect(detail.getByText(/^created /)).toBeVisible();
    await context.userEvent.click(detail.getByRole("button", { name: t("profile-avatar-clear") }));
    await waitFor(async () => expect((await current())?.avatar).toBeUndefined());
    await context.userEvent.upload(detail.getByLabelText(t("profile-avatar-choose")), new File([png], "replacement.png", { type: "image/png" }));
    await waitFor(async () => expect((await current())?.avatar).toMatch(/^data:image\/png/u));
  },
};

export const AddActions: Story = {
  args: { state: "owned" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    const add = groups.getByRole("button", { name: t("friends-add-actions") });
    const body = within(context.canvasElement.ownerDocument.body);
    await context.userEvent.click(add);
    await expect(body.getByRole("menu")).toBeVisible();
    await context.userEvent.keyboard("{Escape}");
    await expect(body.queryByRole("menu")).not.toBeInTheDocument();
    await expect(add).toBeVisible();
    await context.userEvent.click(add);
    await expect(body.getByRole("menuitem", { name: t("friends-add-scan") })).toBeVisible();
  },
};

export const Owned: Story = {
  args: { state: "owned" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    const filters = within(groups.getByRole("group", { name: t("friends-list-filters") }));
    const toggle = filters.getByRole("button", { name: t("groups-list") });
    await context.userEvent.click(toggle);
    await expect(groups.queryByRole("button", { name: "record club" })).not.toBeInTheDocument();
    await context.userEvent.click(toggle);
    await context.userEvent.click(groups.getByRole("button", { name: "record club" }));
    await expect(within(groups.getByRole("region", { name: t("groups-detail") })).getByText("sluggo")).toBeVisible();
    await expect(groups.getByRole("button", { name: t("groups-rename") })).toBeVisible();
    await expect(groups.getByRole("button", { name: t("groups-delete") })).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-back") }));
    await expect(groups.getByRole("button", { name: "record club" })).toBeVisible();
  },
};

export const Member: Story = {
  args: { state: "member" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await context.userEvent.click(groups.getByRole("button", { name: "record club" }));
    await expect(groups.getByText(t("groups-owner", { name: "sluggo" }))).toBeVisible();
    await expect(groups.queryByRole("heading", { name: t("groups-members") })).toBeNull();
    await expect(groups.getByRole("button", { name: t("groups-leave") })).toBeVisible();
  },
};

export const OlderGroup: Story = {
  args: { state: "legacy" },
  play: async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    await context.userEvent.click(await canvas.findByRole("button", { name: "gardeners" }));
    const detail = within(canvas.getByRole("region", { name: t("groups-detail") }));
    await expect(detail.getByRole("heading", { name: "gardeners" })).toBeVisible();
    await expect(detail.queryByText(/^created /)).not.toBeInTheDocument();
    await expect(detail.queryByRole("img")).not.toBeInTheDocument();
  },
};

export const Invited: Story = {
  args: { state: "invited" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await expect(groups.queryByRole("button", { name: t("groups-invitation-accept") })).not.toBeInTheDocument();
    const canvas = within(context.canvasElement);
    const groupsTab = canvas.queryByRole("tab", { name: t("friends-view-groups") });
    if (groupsTab) {
      await context.userEvent.click(groupsTab);
      const groupList = within(canvas.getByRole("tabpanel", { name: t("friends-view-groups") }));
      await expect(groupList.queryByRole("button", { name: t("groups-invitation-accept") })).not.toBeInTheDocument();
    }
    const tab = canvas.getByRole("tab", { name: new RegExp(`^${t("panel-inbox")}`) });
    await context.userEvent.click(tab);
    const inbox = within(canvas.getByRole("tabpanel", { name: new RegExp(`^${t("panel-inbox")}`) }));
    await expect(inbox.getByRole("button", { name: t("groups-invitation-accept") })).toBeVisible();
    await expect(inbox.getByRole("button", { name: t("groups-invitation-decline") })).toBeVisible();
    await context.userEvent.click(inbox.getByRole("button", { name: t("groups-invitation-accept") }));
    await waitFor(async () => expect((await (context.loaded.world as World).peers.nancy.snapshot()).groups.memberOf
      .some(group => group.name === "record club")).toBe(true));
  },
};

export const InvitedWithSeparateGroups: Story = { ...Invited, args: { state: "invited", separate: true } };

export const ErrorState: Story = {
  name: "Error",
  args: { state: "error" },
  play: async context => {
    const { t, groups } = await groupsView(context);
    await context.userEvent.click(groups.getByRole("button", { name: "record club" }));
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-invite-someone") }));
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-send-invite") }));
    await expect(groups.getByRole("alert")).toHaveTextContent(t("groups-invite-unreachable"));
    await expect(groups.getByRole("button", { name: t("groups-invite-retry") })).toBeVisible();
  },
};

export const Separate: Story = {
  args: { state: "owned", separate: true },
  play: async context => {
    const { t, groups: friends } = await groupsView(context);
    await expect(friends.queryByRole("button", { name: t("groups-list") })).not.toBeInTheDocument();
    const canvas = within(context.canvasElement);
    await context.userEvent.click(canvas.getByRole("tab", { name: t("friends-view-groups") }));
    const groups = within(canvas.getByRole("tabpanel", { name: t("friends-view-groups") }));
    const search = groups.getByRole("searchbox", { name: t("groups-search") });
    await context.userEvent.type(search, "absent");
    await expect(groups.getByText(t("groups-no-match"))).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("list-search-clear") }));
    await expect(groups.getByRole("button", { name: "record club" })).toBeVisible();
    await context.userEvent.click(groups.getByRole("button", { name: t("groups-new") }));
    await expect(groups.getByRole("button", { name: t("groups-create") })).toBeDisabled();
  },
};
