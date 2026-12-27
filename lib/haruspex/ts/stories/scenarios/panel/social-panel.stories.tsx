import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld, cast, settleScenario } from "@freqhole/haruspex/testing";
import { For, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fireEvent, waitFor, within } from "storybook/test";
import { people, setNancyAvatar } from "../../_data/cast";
import { Flyout, Stage, Pane } from "../../_stage/stage";
import { storyTranslator } from "../../_support/pseudo";
import { autoplay } from "../../_support/autoplay";
import { friendRequestScenario } from "../friends/scenario-world";

const names = ["nancy", "sluggo", "fritzi"] as const;
type Name = typeof names[number];
type World = ReturnType<typeof buildWorld>;

function delayProfileSnapshot(peer: World["peers"]["fritzi"]): World["peers"]["fritzi"] {
  const snapshot = peer.snapshot.bind(peer);
  const subscribe = peer.subscribe.bind(peer);
  const listeners = new Set<() => void>();
  let staleSelf: Awaited<ReturnType<typeof peer.snapshot>>["self"] | undefined;
  let hold = false;
  const profile: typeof peer.profile = {
    get: () => peer.profile.get(),
    update: async patch => {
      staleSelf = (await snapshot()).self;
      hold = true;
      const result = await peer.profile.update(patch);
      if (result.ok) {
        setTimeout(() => {
          hold = false;
          listeners.forEach(listener => listener());
        }, 300);
      } else {
        hold = false;
      }
      return result;
    },
  };
  return new Proxy(peer, {
    get(target, key) {
      if (key === "profile") return profile;
      if (key === "snapshot") return async () => {
        const current = await snapshot();
        return hold && staleSelf ? { ...current, self: staleSelf } : current;
      };
      if (key === "subscribe") return (listener: () => void) => {
        listeners.add(listener);
        const cancel = subscribe(listener);
        return () => {
          listeners.delete(listener);
          cancel();
        };
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function LiveStage(props: { world: World; chat?: "off" }) {
  const t = useT();
  onCleanup(() => {
    void Promise.all(names.map(name => props.world.peers[name].close()))
      .catch(cause => console.error("could not close panel story peers", cause));
  });
  return (
    <Stage ariaLabel={t("panel-stage")}>
      <For each={names}>{name => (
        <Pane cast={name}>
          <SocialPanel peer={name === "fritzi" ? delayProfileSnapshot(props.world.peers[name]) : props.world.peers[name]}
            Flyout={Flyout} chat={props.chat} showUnavailable />
        </Pane>
      )}</For>
    </Stage>
  );
}

function EmptyPanelStage(props: { world: World; name: Name }) {
  const t = useT();
  onCleanup(() => { void Promise.all(names.map(name => props.world.peers[name].close())); });
  return (
    <Stage ariaLabel={t("panel-stage")}>
      <Pane cast={props.name}>
        <SocialPanel peer={props.world.peers[props.name]} showUnavailable />
      </Pane>
    </Stage>
  );
}

// the world is built in a loader so play functions can drive its manual clock without a visible control
const meta = {
  title: "Scenarios/Panel/Social panel",
  parameters: { haruspex: { flow: "panel" } },
  loaders: [async () => {
    const world = buildWorld(names);
    try {
      await setNancyAvatar(world.peers.nancy);
      return { world };
    } catch (error) {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
      throw error;
    }
  }],
  render: (_args, { loaded }) => <LiveStage world={loaded.world as World} />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Live: Story = {
  parameters: { haruspex: { strip: friendRequestScenario } },
  play: autoplay(async ({ canvasElement, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const strip = within(canvasElement.querySelector<HTMLElement>(".sb-stage-strip")!);
    await userEvent.click(strip.getByText(t("network-player")));
    const send = strip.getByRole("button", { name: t("network-step-send", { actor: people.nancy.name, target: "sluggo" }) });
    const accept = strip.getByRole("button", { name: t("network-step-accept", { actor: people.sluggo.name, source: "nancy" }) });
    await userEvent.click(send);
    await waitFor(() => expect(send).toBeDisabled());
    await userEvent.click(accept);
    await waitFor(() => expect(accept).toBeDisabled());
    await expect(strip.queryByRole("alert")).toBeNull();
  }),
};

export const GroupLifecycle: Story = {
  render: (_args, { loaded }) => <LiveStage world={loaded.world as World} chat="off" />,
  play: async context => {
    const { t, pane } = steps(context);
    const world = context.loaded.world as World;
    const request = await world.peers.nancy.addFriend(cast.sluggo.key);
    expect(request.ok).toBe(true);
    await settleScenario(world.env);
    const incoming = (await world.peers.sluggo.snapshot()).requests.incoming
      .find(item => item.person.id === cast.nancy.key && item.status === "pending");
    if (!incoming) throw new Error("sluggo did not receive the friend request");
    expect((await world.peers.sluggo.respondToRequest(incoming.id, "accept")).ok).toBe(true);
    await settleScenario(world.env);

    const nancy = await pane("nancy");
    await context.userEvent.click(nancy.getByRole("button", { name: t("friends-add-actions") }));
    await context.userEvent.click(within(context.canvasElement.ownerDocument.body).getByRole("menuitem", { name: t("groups-new") }));
    await context.userEvent.type(nancy.getByRole("textbox", { name: t("groups-name") }), "radio club");
    await context.userEvent.click(nancy.getByRole("button", { name: t("groups-create") }));
    await waitFor(() => expect(nancy.getByRole("button", { name: "radio club" })).toBeVisible());
    const firstGroup = (await world.peers.nancy.snapshot()).groups.owned.find(group => group.name === "radio club");
    if (!firstGroup) throw new Error("nancy's group was not created");
    await context.userEvent.click(nancy.getByRole("button", { name: firstGroup.name }));
    await context.userEvent.click(nancy.getByRole("button", { name: t("groups-invite-someone") }));
    await expect(within(nancy.getByRole("region", { name: t("groups-detail") })).getByText("sluggo")).toBeVisible();
    await expect(nancy.queryByText("fritzi")).toBeNull();
    expect(await world.peers.nancy.groups.invite(firstGroup.id, cast.fritzi.key))
      .toMatchObject({ ok: false, reason: "not_a_friend" });
    await context.userEvent.click(nancy.getByRole("button", { name: t("groups-send-invite") }));
    await settleScenario(world.env);
    const sluggo = await pane("sluggo");
    await context.userEvent.click(sluggo.getByRole("tab", { name: new RegExp(`^${t("panel-inbox")}`) }));
    await context.userEvent.click(await sluggo.findByRole("button", { name: t("groups-invitation-accept") }));
    await settleScenario(world.env);

    const second = await world.peers.nancy.groups.create("listening room");
    if (!second.ok) throw new Error(`could not create the second group: ${second.detail}`);
    const secondInvite = await world.peers.nancy.groups.invite(second.value, cast.sluggo.key);
    if (!secondInvite.ok) throw new Error(`could not invite sluggo to the second group: ${secondInvite.detail}`);
    await settleScenario(world.env);
    const secondReceived = (await world.peers.sluggo.snapshot()).groups.invites.find(item => item.group.id === second.value);
    if (!secondReceived) throw new Error("sluggo did not receive the second group invitation");
    expect((await world.peers.sluggo.groups.respondToInvite(secondReceived.id, "accept")).ok).toBe(true);
    await settleScenario(world.env);

    await waitFor(() => expect(within(nancy.getByRole("region", { name: t("groups-detail") })).getByText("sluggo")).toBeVisible());
    const sluggoRow = within(nancy.getByRole("region", { name: t("groups-detail") })).getByText("sluggo")
      .closest(".hx-group-panel__member")?.querySelector("[data-row-trigger]");
    if (!sluggoRow) throw new Error("sluggo has no member row");
    await context.userEvent.pointer({ keys: "[MouseRight]", target: sluggoRow });
    await context.userEvent.click(await within(context.canvasElement.ownerDocument.body)
      .findByRole("menuitem", { name: t("groups-remove-member", { name: "sluggo" }) }));
    await context.userEvent.click(nancy.getByRole("button", { name: t("devices-confirm-removal") }));
    await settleScenario(world.env);
    await waitFor(async () => expect((await world.peers.nancy.snapshot()).groups.owned
      .find(group => group.id === firstGroup.id)?.members.some(member => member.person.id === cast.sluggo.key)).toBe(false));

    await context.userEvent.click(sluggo.getByRole("tab", { name: new RegExp(`^${t("friends-list-title")}`) }));
    await context.userEvent.click(sluggo.getByRole("button", { name: "listening room" }));
    await context.userEvent.click(sluggo.getByRole("button", { name: t("groups-leave") }));
    await context.userEvent.click(sluggo.getByRole("button", { name: t("groups-confirm-leave") }));
    await settleScenario(world.env);
    await waitFor(async () => expect((await world.peers.sluggo.snapshot()).groups.memberOf
      .some(group => group.id === second.value)).toBe(false));
  },
};

export const NoIncomingRequests: Story = {
  render: (_args, { loaded }) => <EmptyPanelStage world={loaded.world as World} name="nancy" />,
  play: async context => {
    const { t, pane, openInbox } = steps(context);
    const world = context.loaded.world as World;
    await world.peers.nancy.addFriend(cast.sluggo.key);
    await settleScenario(world.env);
    const nancy = await pane("nancy");
    await openInbox(nancy);
    const pills = within(nancy.getByRole("group", { name: t("requests-list-filter") }));
    await expect(pills.getByRole("button", { name: new RegExp(`^${t("requests-list-outgoing")}`) })).toBeVisible();
    await expect(pills.queryByRole("button", { name: new RegExp(`^${t("requests-list-incoming")}`) })).toBeNull();
  },
};

export const NoOutgoingRequests: Story = {
  render: (_args, { loaded }) => <EmptyPanelStage world={loaded.world as World} name="sluggo" />,
  play: async context => {
    const { t, pane, openInbox } = steps(context);
    const world = context.loaded.world as World;
    await world.peers.nancy.addFriend(cast.sluggo.key);
    await settleScenario(world.env);
    const sluggo = await pane("sluggo");
    await openInbox(sluggo);
    const pills = within(sluggo.getByRole("group", { name: t("requests-list-filter") }));
    await expect(pills.getByRole("button", { name: new RegExp(`^${t("requests-list-incoming")}`) })).toBeVisible();
    await expect(pills.queryByRole("button", { name: new RegExp(`^${t("requests-list-outgoing")}`) })).toBeNull();
  },
};

export const NoFriends: Story = {
  play: async context => {
    const { t, pane } = steps(context);
    const panel = await pane("nancy");
    await expect(panel.getByText(t("friends-list-empty"))).toBeVisible();
    await expect(panel.getByText(t("friends-list-empty-detail"))).toBeVisible();
  },
};

export const NoRequests: Story = {
  play: async context => {
    const { t, pane, openInbox } = steps(context);
    const panel = await pane("nancy");
    await openInbox(panel);
    await expect(panel.queryByRole("heading", { name: t("requests-list-title") })).not.toBeInTheDocument();
    await expect(panel.getByText(t("requests-list-empty"))).toBeVisible();
    await expect(panel.getByText(t("requests-list-empty-detail"))).toBeVisible();
  },
};

export const ConsistentWidth: Story = {
  render: (_args, { loaded }) => <EmptyPanelStage world={loaded.world as World} name="nancy" />,
  play: async context => {
    const { t, pane, openProfile } = steps(context);
    const world = context.loaded.world as World;
    await expect(await world.peers.nancy.profile.update({ bio: `https://example.com/${"long".repeat(40)}` }))
      .toMatchObject({ ok: true });
    await world.peers.sluggo.addFriend(cast.nancy.key);
    await settleScenario(world.env);
    const panel = await pane("nancy");
    const root = context.canvasElement.querySelector<HTMLElement>(".hx-social-panel-root");
    const popover = root?.querySelector<HTMLElement>(".hx-social-panel");
    if (!root || !popover) throw new Error("missing social panel");
    const body = () => panel.getByRole("tabpanel").querySelector<HTMLElement>(".hx-panel-popover__body")!;
    const tabs = ["friends-list-title", "panel-inbox", "settings-title"] as const;
    const width = popover.getBoundingClientRect().width;
    await expect(width).toBe(448);
    for (const key of tabs) {
      await context.userEvent.click(panel.getByRole("tab", { name: name => name.startsWith(t(key)) }));
      await expect(popover.getBoundingClientRect().width).toBe(width);
      await expect(body().scrollWidth).toBeLessThanOrEqual(body().clientWidth);
    }
    await expect(panel.queryByRole("heading", { name: t("settings-title") })).not.toBeInTheDocument();
    await openProfile(panel);
    await context.userEvent.click(panel.getByRole("button", { name: t("profile-edit") }));
    await expect(popover.getBoundingClientRect().width).toBe(width);
    await expect(body().scrollWidth).toBeLessThanOrEqual(body().clientWidth);
    await context.userEvent.click(panel.getByRole("tab", { name: t("friends-list-title") }));
    // nancy has no friends here, so the empty state offers "add friend" directly.
    await context.userEvent.click(panel.getByRole("button", { name: t("friends-list-empty-add") }));
    await context.userEvent.type(panel.getByRole("textbox", { name: t("friends-add-their-id") }), cast.sluggo.key);
    await expect(popover.getBoundingClientRect().width).toBe(width);
    await expect(body().scrollWidth).toBeLessThanOrEqual(body().clientWidth);
    await context.userEvent.click(panel.getByRole("button", { name: t("friends-detail-cancel") }));
    // nothing to filter yet, so the search row and its pills stay hidden.
    await expect(panel.queryByRole("group", { name: t("friends-list-filters") })).not.toBeInTheDocument();
    await expect(panel.queryByRole("searchbox", { name: t("friends-list-search") })).not.toBeInTheDocument();
    root.style.setProperty("--hx-social-panel-width", "24rem");
    await expect(popover.getBoundingClientRect().width).toBe(384);
    for (const key of tabs) {
      await context.userEvent.click(panel.getByRole("tab", { name: name => name.startsWith(t(key)) }));
      await expect(popover.getBoundingClientRect().width).toBe(384);
    }
    await expect(popover).not.toHaveAttribute("data-compact");
    root.style.setProperty("--hx-social-panel-width", "20rem");
    await waitFor(() => expect(popover).toHaveAttribute("data-compact"));
    // narrow: notifications and settings show their icons and keep their names.
    for (const key of ["panel-inbox", "settings-title"] as const) {
      const tab = panel.getByRole("tab", { name: name => name.startsWith(t(key)) });
      await expect(tab.querySelector("[data-tab-icon]")).toBeVisible();
      await expect(tab).toHaveAttribute("title", t(key));
    }
    root.style.setProperty("--hx-social-panel-width", "36rem");
    await openProfile(panel);
    const card = body().querySelector<HTMLElement>(".hx-profile-tab");
    if (!card) throw new Error("missing profile card");
    await expect(popover.getBoundingClientRect().width).toBe(576);
    await expect(card.getBoundingClientRect().width).toBe(body().clientWidth - 16);
    root.style.setProperty("--hx-social-panel-width", "200vw");
    await expect(popover.getBoundingClientRect().width).toBe(window.innerWidth);
  },
};

export const ConsistentWidthCustomFlyout: Story = {
  play: async context => {
    const { t, pane } = steps(context);
    const panel = await pane("nancy");
    const root = context.canvasElement.querySelector<HTMLElement>('[data-cast="nancy"] .hx-social-panel-root');
    const popover = root?.querySelector<HTMLElement>(".hx-social-panel");
    if (!root || !popover) throw new Error("missing social panel");
    const width = popover.getBoundingClientRect().width;
    await expect(width).toBeGreaterThan(0);
    for (const key of ["panel-inbox", "settings-title", "friends-list-title"] as const) {
      await context.userEvent.click(panel.getByRole("tab", { name: t(key) }));
      await expect(popover.getBoundingClientRect().width).toBe(width);
    }
    root.style.setProperty("--hx-social-panel-width", "16rem");
    await expect(popover.getBoundingClientRect().width).toBe(256);
    root.style.setProperty("--hx-social-panel-width", "12rem");
    const tabs = popover.querySelector<HTMLElement>("[data-scroll-viewport]");
    if (!tabs) throw new Error("missing panel tabs");
    const buttons = Array.from(tabs.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([hidden])'));
    await waitFor(() => expect(tabs.parentElement).toHaveAttribute("data-fade-end"));
    for (const button of buttons) await expect(button.getBoundingClientRect().top).toBe(buttons[0].getBoundingClientRect().top);
    buttons.at(-1)?.focus();
    await waitFor(() => expect(tabs.scrollLeft).toBeGreaterThan(0));
    await waitFor(() => expect(tabs.parentElement).toHaveAttribute("data-fade-start"));
    buttons[0].focus();
    await waitFor(() => expect(tabs.scrollLeft).toBe(0));
  },
};

export const ThreePanelsOpen: Story = {
  play: async context => {
    const { pane } = steps(context);
    for (const name of names) await pane(name);
    await context.userEvent.click(context.canvasElement);
    for (const name of names) {
      const frame = context.canvasElement.querySelector<HTMLElement>(`.sb-stage-pane[data-cast="${name}"]`);
      if (!frame) throw new Error(`missing pane for ${name}`);
      const trigger = frame.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      const flyout = frame.querySelector<HTMLElement>(".sb-stage-flyout");
      if (!trigger || !flyout) throw new Error(`missing panel for ${name}`);
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(flyout).toBeVisible();
      await expect(getComputedStyle(flyout).position).toBe("static");
      const frameBounds = frame.getBoundingClientRect();
      const flyoutBounds = flyout.getBoundingClientRect();
      await expect(flyoutBounds.bottom).toBeLessThanOrEqual(frameBounds.bottom);
      await expect(flyoutBounds.right).toBeLessThanOrEqual(frameBounds.right);
    }
  },
};

export const AccentColors: Story = {
  play: async context => {
    const { t, pane, openProfile } = steps(context);
    const profile = await pane("fritzi");
    await openProfile(profile);
    await context.userEvent.click(profile.getByRole("button", { name: t("profile-edit") }));
    const trigger = profile.getByRole("button", { name: t("profile-accent") });
    const picker = trigger.parentElement;
    if (!picker) throw new Error("missing accent picker");
    picker.style.setProperty("--hx-avatar-blue", "rgb(10, 20, 30)");
    await context.userEvent.click(profile.getByText(t("profile-accent"), { selector: "span" }));
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await context.userEvent.click(trigger);
    const group = profile.getByRole("radiogroup", { name: t("profile-accent") });
    await expect(within(group).getAllByRole("radio")).toHaveLength(9);
    const blue = group.querySelector<HTMLButtonElement>(".hx-accent-swatch--blue");
    if (!blue) throw new Error("missing blue accent");
    await expect(blue).toHaveAttribute("title", t("profile-accent-blue"));
    await expect(profile.getByRole("radio", { name: t("profile-no-accent") })).toHaveAttribute("title", t("profile-no-accent"));
    const custom = profile.getByLabelText(t("profile-accent-custom"));
    await expect(custom).toHaveAttribute("title", t("profile-accent-custom"));
    await expect(custom.parentElement).not.toHaveAttribute("data-selected");
    const bounds = picker.getBoundingClientRect();
    const customBounds = custom.getBoundingClientRect();
    await expect(customBounds.right).toBeLessThanOrEqual(bounds.right);
    await context.userEvent.click(blue);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(trigger).toHaveStyle({ "background-color": "rgb(10, 20, 30)" }));
    await context.userEvent.click(trigger);
    fireEvent.input(custom, { target: { value: "#123456" } });
    await expect(custom.parentElement).toHaveAttribute("data-selected", "true");
    await waitFor(() => expect(trigger).toHaveStyle({ "background-color": "rgb(18, 52, 86)" }));
    const profileRoot = profile.getByRole("region", { name: t("profile-view-title") });
    const preview = profileRoot.querySelector<HTMLElement>(".hx-avatar-picker__fallback");
    if (!preview) throw new Error("missing avatar preview");
    await expect(getComputedStyle(preview).backgroundColor).toBe("rgb(18, 52, 86)");
    await expect(getComputedStyle(preview).color).toBe("rgb(255, 255, 255)");
    await context.userEvent.keyboard("{Escape}");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(profile.getByRole("button", { name: t("profile-cancel") })).toBeVisible();
    await context.userEvent.click(profile.getByRole("button", { name: t("profile-save") }));
    await waitFor(() => {
      const element = profile.getByRole("region", { name: t("profile-view-title") }).querySelector<HTMLElement>(".hx-person__avatar");
      if (!element) throw new Error("missing saved avatar");
      expect(getComputedStyle(element).backgroundColor).toBe("rgb(18, 52, 86)");
      const triggerAvatar = element.closest(".hx-social-panel-root")?.querySelector<HTMLElement>(".hx-panel-toolbar__avatar");
      if (!triggerAvatar) throw new Error("missing panel trigger avatar");
      expect(getComputedStyle(triggerAvatar).backgroundColor).toBe("rgb(18, 52, 86)");
      expect(getComputedStyle(triggerAvatar).color).toBe("rgb(255, 255, 255)");
    });
    await expect(profile.queryByText(/#123456/u)).toBeNull();
    await context.userEvent.click(profile.getByRole("button", { name: t("profile-edit") }));
    await context.userEvent.click(profile.getByRole("button", { name: t("profile-accent") }));
    await expect(profile.getByLabelText(t("profile-accent-custom")).parentElement).toHaveAttribute("data-selected", "true");
    await context.userEvent.click(profile.getByRole("radio", { name: t("profile-no-accent") }));
    await expect(profile.getByRole("button", { name: t("profile-accent") }).querySelector("svg")).not.toBeNull();
  },
};

export const ThemeButtons: Story = {
  play: async context => {
    const { t, pane, openProfile, openAdd } = steps(context);
    const friends = await pane("nancy");
    await openAdd(friends);
    await context.userEvent.type(friends.getByRole("textbox", { name: t("friends-add-their-id") }), cast.sluggo.key);
    const profile = await pane("fritzi");
    const add = friends.getByRole("button", { name: t("friends-add-send") });
    await openProfile(profile);
    await context.userEvent.click(profile.getByRole("button", { name: t("profile-edit") }));
    await context.userEvent.type(profile.getByRole("textbox", { name: t("profile-name") }), "!");
    const save = profile.getByRole("button", { name: t("profile-save") });
    const colors = (button: HTMLElement) => {
      const style = getComputedStyle(button);
      return [style.backgroundColor, style.color, style.borderRadius];
    };
    await expect(colors(save)).toEqual(colors(add));
    await expect(getComputedStyle(save).color).toBe("rgb(255, 255, 255)");
    const theme = context.canvasElement.querySelector<HTMLElement>("[data-theme]");
    if (!theme) throw new Error("missing theme");
    theme.style.setProperty("--hx-accent", "#163a87");
    theme.style.setProperty("--hx-accent-contrast", "#ffffff");
    await expect(colors(save)).toEqual(colors(add));
    await expect(getComputedStyle(save).backgroundColor).toBe("rgb(22, 58, 135)");
  },
};

export const PopoverPlacement: Story = {
  name: "Panel / Popover placement",
  render: (_args, { loaded }) => {
    const world = loaded.world as World;
    return (
      <Stage ariaLabel="social panel popover placement">
        <Pane cast="nancy" name="nancy">
          <div style={{ "min-height": "38rem" }}>
            <SocialPanel peer={world.peers.nancy} showUnavailable />
          </div>
        </Pane>
      </Stage>
    );
  },
};

function steps({ canvasElement, globals, userEvent }: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(globals.locale);
  const pane = async (name: Name) => {
    const heading = await within(canvasElement).findByRole("heading", { name: people[name].name });
    const frame = heading.closest("section");
    if (!frame) throw new Error(`missing pane for ${name}`);
    const frameQueries = within(frame);
    const trigger = frameQueries.getAllByRole("button").find(button => button.hasAttribute("aria-expanded"));
    if (!trigger) throw new Error(`missing panel trigger for ${name}`);
    if (trigger.getAttribute("aria-expanded") === "false") await userEvent.click(trigger);
    return within(await frameQueries.findByRole("region", {
      name: t("panel-region", { name: people[name].name }),
    }));
  };
  // an empty friends list offers "add friend" directly; otherwise it sits in the add menu.
  const addControl = (panel: Awaited<ReturnType<typeof pane>>) => panel.findByRole("button", {
    name: name => name === t("friends-add-actions") || name === t("friends-list-empty-add"),
  });
  const openAdd = async (panel: Awaited<ReturnType<typeof pane>>) => {
    const add = await addControl(panel);
    await userEvent.click(add);
    if (add.getAttribute("aria-haspopup")) {
      await userEvent.click(within(canvasElement.ownerDocument.body).getByRole("menuitem", { name: t("friends-add-title") }));
    }
  };
  const send = async (from: Name, to: Name) => {
    const sender = await pane(from);
    await openAdd(sender);
    const peerId = sender.getByRole("textbox", { name: t("friends-add-their-id") });
    await userEvent.type(peerId, cast[to].key);
    await expect(peerId).toHaveValue(cast[to].key);
    await userEvent.click(sender.getByRole("button", { name: t("friends-add-send") }));
    await addControl(sender);
  };
  const openInbox = (panel: Awaited<ReturnType<typeof pane>>) =>
    userEvent.click(panel.getByRole("tab", { name: name => name.startsWith(t("panel-inbox")) }));
  const openProfile = async (panel: Awaited<ReturnType<typeof pane>>) => {
    await userEvent.click(panel.getByRole("tab", { name: t("settings-title") }));
    await userEvent.click(panel.getByRole("button", { name: new RegExp(`^${t("profile-view-title")}`) }));
  };
  const respond = async (from: Name, to: Name, action: "accept" | "decline" | "block") => {
    const recipient = await pane(to);
    await openInbox(recipient);
    const request = within(await recipient.findByRole("article", {
      name: t("requests-card-incoming", { name: people[from].name }),
    }));
    await userEvent.click(request.getByRole("button", { name: t(`requests-action-${action}`) }));
  };
  return { t, pane, send, respond, openInbox, openProfile, openAdd };
}

export const AcceptAndPresence: Story = {
  play: async context => {
    const { userEvent } = context;
    const { t, pane, send, respond } = steps(context);
    const world = context.loaded.world as World;
    const tick = async () => {
      world.clock.advance(60_000);
      await settleScenario(world.env);
    };
    await send("nancy", "sluggo");
    await respond("nancy", "sluggo", "accept");
    const nancy = await pane("nancy");
    const sluggo = await pane("sluggo");
    await userEvent.click(sluggo.getByRole("tab", { name: t("friends-list-title") }));
    await userEvent.type(nancy.getByRole("searchbox", { name: t("friends-list-search") }), people.sluggo.name);
    await userEvent.type(sluggo.getByRole("searchbox", { name: t("friends-list-search") }), people.nancy.name);
    await expect(await nancy.findByText(people.sluggo.name)).toBeVisible();
    await expect(await sluggo.findByText(people.nancy.name)).toBeVisible();

    await tick();
    // the presence is the dot on sluggo's avatar in nancy's list, named by its text alternative.
    const presenceOf = () => nancy.getByText(people.sluggo.name).closest(".hx-people-row")?.querySelector(".hx-avatar-status");
    await waitFor(() => {
      expect(presenceOf()?.querySelector(".hx-avatar-status__dot")).toHaveAttribute("data-presence", "online");
      expect(presenceOf()?.querySelector(".hx-avatar-status__text")).toHaveTextContent(t("people-presence-online"));
    });
    await userEvent.click(sluggo.getByRole("tab", { name: t("settings-title") }));
    await userEvent.click(sluggo.getByRole("button", { name: new RegExp(`^${t("settings-hub-presence")}`) }));
    const nobody = { name: new RegExp(`^${t("settings-hub-nobody")}`) };
    const audience = within(await sluggo.findByRole("group", { name: t("settings-hub-presence") }));
    await userEvent.click(audience.getByRole("radio", nobody));
    await audience.findByRole("radio", { ...nobody, checked: true });
    for (let minute = 0; minute < 3; minute++) await tick();
    await waitFor(() => {
      expect(presenceOf()?.querySelector(".hx-avatar-status__dot")).toHaveAttribute("data-presence", "offline");
      expect(presenceOf()?.querySelector(".hx-avatar-status__text")).toHaveTextContent(t("people-presence-offline"));
    });
  },
};

export const DeclineAndBlock: Story = {
  play: async context => {
    const { userEvent } = context;
    const { t, pane, send, respond, openInbox } = steps(context);
    await send("nancy", "sluggo");
    const nancy = await pane("nancy");
    await openInbox(nancy);
    const outgoing = within(await nancy.findByRole("article", {
      name: t("requests-card-outgoing", { name: people.sluggo.name }),
    }));
    await expect(outgoing.getByText(t("requests-status-pending"))).toBeVisible();
    await respond("nancy", "sluggo", "decline");
    await userEvent.click(await nancy.findByRole("button", { name: new RegExp(`^${t("requests-list-resolved")}`) }));
    await expect(await nancy.findByText(t("requests-status-declined"))).toBeVisible();
    await send("fritzi", "sluggo");
    await respond("fritzi", "sluggo", "block");
    const sluggo = await pane("sluggo");
    await waitFor(() => expect(sluggo.queryByRole("button", { name: t("requests-action-block") })).toBeNull());
    await userEvent.click(sluggo.getByRole("tab", { name: t("friends-list-title") }));
    await expect(sluggo.getByText(t("friends-list-empty"))).toBeVisible();
  },
};

export const EditProfile: Story = {
  play: async context => {
    const { userEvent } = context;
    const { t, pane, openProfile } = steps(context);
    const fritzi = await pane("fritzi");
    await openProfile(fritzi);
    const key = fritzi.getByTitle(cast.fritzi.key);
    await expect(key).toBeVisible();
    await expect(key).toHaveTextContent(/^ed25519-v1:7d7…13c4bf$/);
    const body = fritzi.getByRole("tabpanel");
    await expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    const copy = fritzi.getByRole("button", { name: t("panel-copy-peer-id") });
    await expect(copy).toBeVisible();
    await expect(copy.getBoundingClientRect().top).toBeLessThan(key.getBoundingClientRect().bottom);
    await expect(copy.getBoundingClientRect().bottom).toBeGreaterThan(key.getBoundingClientRect().top);
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-edit") }));
    await expect(fritzi.queryByTitle(cast.fritzi.key)).toBeNull();
    await expect(fritzi.queryByRole("button", { name: t("panel-copy-peer-id") })).toBeNull();
    const name = fritzi.getByRole("textbox", { name: t("profile-name") });
    await expect(name).toHaveFocus();
    const invalidName = "n".repeat(65);
    await userEvent.clear(name);
    await userEvent.type(name, invalidName);
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-save") }));
    await expect(await fritzi.findByRole("alert")).toHaveTextContent(t("profile-error-display-name-too-long"));
    await expect(name).toHaveValue(invalidName);

    const updatedName = "zoe";
    const bio = "keeps the neighborhood tape library";
    await userEvent.clear(name);
    await userEvent.type(name, updatedName);
    const bioField = fritzi.getByRole("textbox", { name: t("profile-bio") });
    await userEvent.clear(bioField);
    await userEvent.type(bioField, bio);
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-save") }));
    await expect(await fritzi.findByText(updatedName)).toBeVisible();
    await expect(await fritzi.findByText(bio)).toBeVisible();
    await expect(fritzi.getByTitle(cast.fritzi.key)).toBeVisible();
    const toolbar = context.canvasElement.querySelector<HTMLButtonElement>(
      '.sb-stage-pane[data-cast="fritzi"] .hx-panel-toolbar__profile',
    );
    if (!toolbar) throw new Error("missing fritzi toolbar avatar");
    await waitFor(() => expect(toolbar.getAttribute("aria-label")).toContain(updatedName));
    await waitFor(() => expect(toolbar.querySelector(".hx-panel-toolbar__avatar")?.getAttribute("data-glyph")).toBe("Z"));

    await userEvent.click(fritzi.getByRole("button", { name: t("profile-edit") }));
    const discarded = fritzi.getByRole("textbox", { name: t("profile-name") });
    await userEvent.clear(discarded);
    await userEvent.type(discarded, "discarded edit");
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-cancel") }));
    await expect(await fritzi.findByText(updatedName)).toBeVisible();
    await expect(fritzi.getByTitle(cast.fritzi.key)).toBeVisible();
    await userEvent.click(fritzi.getByRole("tab", { name: t("friends-list-title") }));
    await openProfile(fritzi);
    await expect(fritzi.getByText(updatedName)).toBeVisible();
  },
};
