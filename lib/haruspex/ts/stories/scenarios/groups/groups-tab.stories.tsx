import { buildScenarioWorld, buildWorld, cast, expectScenarioPasses, parseScenario, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import type { Peer } from "@freqhole/haruspex/peer";
import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { createResource, onCleanup, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within, waitFor } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import legacyGroup from "../../../../rust/fixtures/scenarios/groups/group-card-from-older-owner.json?raw";

type Setup = "empty" | "owned" | "member" | "invited" | "error" | "legacy";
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

async function prepareWorld(state: Setup) {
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

function GroupsExample(props: { setup: Setup; world: World; separate?: boolean }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  const peer = props.setup === "error" ? offlineInvite(props.world.peers.nancy)
    : props.world.peers[props.setup === "legacy" ? "sluggo" : "nancy"];
  return <SocialPanel peer={peer} open chat="off" groups={props.separate ? "tab" : "mixed"} />;
}

// each state builds its own world; a play waits for it here, keyed by state name.
const worlds = new Map<string, Promise<World>>();

type GroupsArgs = { name: string; setup: Setup; separate?: boolean };

function GroupsState(props: GroupsArgs) {
  const ready = prepareWorld(props.setup);
  worlds.set(props.name, ready);
  const [world] = createResource(() => ready);
  return <Show when={world()}>{built => <GroupsExample setup={props.setup} world={built()} separate={props.separate} />}</Show>;
}

const meta = {
  title: "Scenarios/Groups/Groups tab",
  parameters: {
    haruspex: { flow: "panel", needs: [] },
    docs: { description: { story: "group views shown inside the friends panel tab." } },
  },
} satisfies Meta<GroupsArgs>;

export default meta;
type Story = StoryObj<GroupsArgs & { state?: keyof typeof states }>;
type Context = Parameters<NonNullable<Story["play"]>>[0];

async function groupsView(context: Context, scope = within(context.canvasElement), name = "nancy") {
  const t = storyTranslator(context.globals.locale);
  const panel = await scope.findByRole("region", { name: t("panel-region", { name }) });
  const friends = within(panel).getByRole("tabpanel", { name: t("friends-list-title") });
  return { t, groups: within(friends) };
}

export const Default: Story = {
  loaders: [async () => ({ world: await prepareWorld("owned") })],
  render: (_args, { loaded }) => <GroupsExample setup="owned" world={loaded.world as World} />,
  play: autoplay(async context => {
    await context.step("the add menu opens, closes with escape and offers a scan", async () => {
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
      await context.userEvent.keyboard("{Escape}");
    });
    await context.step("the groups filter hides groups and an owned group opens its detail", async () => {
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
    });
    await context.step("people and group menus by hover, touch, long press, keyboard and right click", async () => {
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
    });
  }),
};

const states = {
  empty: { caption: "nobody yet: the empty state carries the add actions and a group can still be made.", args: { name: "empty", setup: "empty" } },
  member: { caption: "a member of someone else's group can leave but does not see the member list.", args: { name: "member", setup: "member" } },
  invited: { caption: "a group invitation waits in the inbox, not in the friends list.", args: { name: "invited", setup: "invited" } },
  "invited with separate groups": {
    caption: "the same invitation with groups in their own tab.",
    args: { name: "invited with separate groups", setup: "invited", separate: true },
  },
  error: { caption: "an invite to an unreachable friend shows an error with a retry.", args: { name: "error", setup: "error" } },
  "remove member": { caption: "the founder confirms removing a member from the existing roster.", args: { name: "remove member", setup: "owned" } },
  "older group": { caption: "a group card from an older owner, without a created date or avatar.", args: { name: "older group", setup: "legacy" } },
  separate: { caption: "groups in their own tab, with search and a new group form.", args: { name: "separate", setup: "owned", separate: true } },
} as const;

export const States: Story = {
  ...statesStory(states, (args: GroupsArgs) => <GroupsState {...args} />),
  play: autoplay(async context => {
    const { userEvent } = context;
    const state = async (name: keyof typeof states) => ({ scope: inState(context.canvasElement, name), world: await worlds.get(name)! });
    await context.step("empty", async () => {
      const { scope, world } = await state("empty");
      const { t, groups } = await groupsView(context, scope);
      // with nobody yet, the search row is gone and the empty state carries the add actions.
      await expect(groups.queryByRole("searchbox")).not.toBeInTheDocument();
      await expect(groups.queryByRole("group", { name: t("friends-list-filters") })).not.toBeInTheDocument();
      await expect(groups.queryByRole("button", { name: t("friends-add-actions") })).not.toBeInTheDocument();
      await expect(groups.getByRole("button", { name: t("friends-list-empty-add") })).toBeVisible();
      await expect(groups.getByRole("button", { name: t("friends-add-scan") })).toBeVisible();
      await userEvent.click(groups.getByRole("button", { name: t("groups-new") }));
      await expect(groups.getByRole("button", { name: t("groups-create") })).toBeDisabled();
      const picker = groups.getByRole("radiogroup", { name: t("profile-accent") }).closest<HTMLElement>(".hx-accent-picker");
      picker?.style.setProperty("--hx-avatar-blue", "rgb(10, 20, 30)");
      picker?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await userEvent.click(groups.getByRole("radio", { name: t("profile-accent-blue") }));
      await userEvent.type(groups.getByRole("textbox", { name: t("groups-name") }), "color group");
      const image = context.canvasElement.ownerDocument.createElement("canvas");
      const png = await new Promise<Blob>(resolve => image.toBlob(blob => resolve(blob!)));
      await userEvent.upload(groups.getByLabelText(t("profile-avatar-choose")), new File([png], "group.png", { type: "image/png" }));
      await expect(await groups.findByRole("img", { name: t("profile-avatar-preview", { name: "color group" }) })).toBeVisible();
      await userEvent.click(groups.getByRole("button", { name: t("groups-create") }));
      const current = async () => (await world.peers.nancy.snapshot()).groups.owned.find(group => group.name === "color group");
      await waitFor(async () => expect(await current()).toMatchObject({ accent: 0x0a141e, avatar: expect.stringMatching(/^data:image\/png/u) }));
      await userEvent.click(await groups.findByRole("button", { name: "color group" }));
      const detail = within(groups.getByRole("region", { name: t("groups-detail") }));
      await expect(detail.getByText(/^created /)).toBeVisible();
      await userEvent.click(detail.getByRole("button", { name: t("profile-avatar-clear") }));
      await waitFor(async () => expect((await current())?.avatar).toBeUndefined());
      await userEvent.upload(detail.getByLabelText(t("profile-avatar-choose")), new File([png], "replacement.png", { type: "image/png" }));
      await waitFor(async () => expect((await current())?.avatar).toMatch(/^data:image\/png/u));
    });
    await context.step("member", async () => {
      const { scope } = await state("member");
      const { t, groups } = await groupsView(context, scope);
      await userEvent.click(groups.getByRole("button", { name: "record club" }));
      await expect(groups.getByText(t("groups-owner", { name: "sluggo" }))).toBeVisible();
      await expect(groups.queryByRole("heading", { name: t("groups-members") })).toBeNull();
      await expect(groups.getByRole("button", { name: t("groups-leave") })).toBeVisible();
    });
    for (const name of ["invited", "invited with separate groups"] as const) await context.step(name, async () => {
      const { scope, world } = await state(name);
      const { t, groups } = await groupsView(context, scope);
      await expect(groups.queryByRole("button", { name: t("groups-invitation-accept") })).not.toBeInTheDocument();
      const groupsTab = scope.queryByRole("tab", { name: t("friends-view-groups") });
      if (groupsTab) {
        await userEvent.click(groupsTab);
        const groupList = within(scope.getByRole("tabpanel", { name: t("friends-view-groups") }));
        await expect(groupList.queryByRole("button", { name: t("groups-invitation-accept") })).not.toBeInTheDocument();
      }
      await userEvent.click(scope.getByRole("tab", { name: new RegExp(`^${t("panel-inbox")}`) }));
      const inbox = within(scope.getByRole("tabpanel", { name: new RegExp(`^${t("panel-inbox")}`) }));
      await expect(inbox.getByRole("button", { name: t("groups-invitation-accept") })).toBeVisible();
      await expect(inbox.getByRole("button", { name: t("groups-invitation-decline") })).toBeVisible();
      await userEvent.click(inbox.getByRole("button", { name: t("groups-invitation-accept") }));
      await waitFor(async () => expect((await world.peers.nancy.snapshot()).groups.memberOf
        .some(group => group.name === "record club")).toBe(true));
    });
    await context.step("error", async () => {
      const { scope } = await state("error");
      const { t, groups } = await groupsView(context, scope);
      await userEvent.click(groups.getByRole("button", { name: "record club" }));
      await userEvent.click(groups.getByRole("button", { name: t("groups-invite-someone") }));
      await userEvent.click(groups.getByRole("button", { name: t("groups-send-invite") }));
      await expect(groups.getByRole("alert")).toHaveTextContent(t("groups-invite-unreachable"));
      await expect(groups.getByRole("button", { name: t("groups-invite-retry") })).toBeVisible();
    });
    await context.step("remove member", async () => {
      const { scope, world } = await state("remove member");
      const { t, groups } = await groupsView(context, scope);
      await userEvent.click(groups.getByRole("button", { name: "record club" }));
      const detail = within(groups.getByRole("region", { name: t("groups-detail") }));
      const sluggo = detail.getByRole("button", { name: t("friends-open-details-for", { name: "sluggo" }) });
      await userEvent.pointer({ keys: "[MouseRight]", target: sluggo });
      const menu = within(await within(context.canvasElement.ownerDocument.body).findByRole("menu"));
      await userEvent.click(menu.getByRole("menuitem", { name: t("groups-remove-member", { name: "sluggo" }) }));
      const confirm = within(detail.getByRole("region", { name: t("devices-confirm-removal-of", { name: "sluggo" }) }));
      await userEvent.click(confirm.getByRole("button", { name: t("devices-confirm-removal") }));
      await waitFor(async () => expect((await world.peers.nancy.snapshot()).groups.owned[0].members
        .some(member => member.person.name === "sluggo")).toBe(false));
    });
    await context.step("older group", async () => {
      const { scope } = await state("older group");
      const t = storyTranslator(context.globals.locale);
      await userEvent.click(await scope.findByRole("button", { name: "gardeners" }));
      const detail = within(await scope.findByRole("region", { name: t("groups-detail") }));
      await expect(detail.getByRole("heading", { name: "gardeners" })).toBeVisible();
      await expect(detail.queryByText(/^created /)).not.toBeInTheDocument();
      await expect(detail.queryByRole("img")).not.toBeInTheDocument();
    });
    await context.step("separate", async () => {
      const { scope } = await state("separate");
      const { t, groups: friends } = await groupsView(context, scope);
      await expect(friends.queryByRole("button", { name: t("groups-list") })).not.toBeInTheDocument();
      await userEvent.click(scope.getByRole("tab", { name: t("friends-view-groups") }));
      const groups = within(scope.getByRole("tabpanel", { name: t("friends-view-groups") }));
      await userEvent.type(groups.getByRole("searchbox", { name: t("groups-search") }), "absent");
      await expect(groups.getByText(t("groups-no-match"))).toBeVisible();
      await userEvent.click(groups.getByRole("button", { name: t("list-search-clear") }));
      await expect(groups.getByRole("button", { name: "record club" })).toBeVisible();
      await userEvent.click(groups.getByRole("button", { name: t("groups-new") }));
      await expect(groups.getByRole("button", { name: t("groups-create") })).toBeDisabled();
    });
  }),
};
