import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld, cast, settleScenario } from "@freqhole/haruspex/testing";
import { For, onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Stage, Pane } from "../../_stage/stage";
import { storyTranslator } from "../../_support/pseudo";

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

function LiveStage(props: { world: World }) {
  const t = useT();
  onCleanup(() => {
    void Promise.all(names.map(name => props.world.peers[name].close()))
      .catch(cause => console.error("could not close panel story peers", cause));
  });
  return (
    <Stage ariaLabel={t("panel-stage")}>
      <For each={names}>{name => (
        <Pane cast={name}>
          <SocialPanel peer={name === "fritzi" ? delayProfileSnapshot(props.world.peers[name]) : props.world.peers[name]} showUnavailable />
        </Pane>
      )}</For>
    </Stage>
  );
}

// the world is built in a loader so play functions can drive its manual clock without a visible control
const meta = {
  title: "Scenarios/Panel/Social panel",
  parameters: { haruspex: { flow: "panel" } },
  loaders: [() => ({ world: buildWorld(names) })],
  render: (_args, { loaded }) => <LiveStage world={loaded.world as World} />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Live: Story = {};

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
  const send = async (from: Name, to: Name) => {
    const sender = await pane(from);
    await userEvent.click(sender.getByRole("button", { name: t("friends-add-title") }));
    const peerId = sender.getByRole("textbox", { name: t("friends-add-their-id") });
    await userEvent.type(peerId, cast[to].key);
    await expect(peerId).toHaveValue(cast[to].key);
    await userEvent.click(sender.getByRole("button", { name: t("friends-add-send") }));
    await sender.findByRole("button", { name: t("friends-add-title") });
  };
  const respond = async (from: Name, to: Name, action: "accept" | "decline" | "block") => {
    const recipient = await pane(to);
    await userEvent.click(recipient.getByRole("tab", { name: t("requests-list-title") }));
    const request = within(await recipient.findByRole("article", {
      name: t("requests-card-incoming", { name: people[from].name }),
    }));
    await userEvent.click(request.getByRole("button", { name: t(`requests-action-${action}`) }));
  };
  return { t, pane, send, respond };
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
    await expect(await nancy.findByText(people.sluggo.name)).toBeVisible();
    await expect(await sluggo.findByText(people.nancy.name)).toBeVisible();

    await tick();
    await waitFor(() => expect(nancy.getByText(t("people-presence-online"))).toBeVisible());
    await userEvent.click(sluggo.getByRole("tab", { name: t("settings-title") }));
    const audience = within(sluggo.getByRole("radiogroup", { name: t("settings-presence-heading") }));
    await userEvent.click(audience.getByRole("radio", { name: t("settings-presence-nobody") }));
    await audience.findByRole("radio", { name: t("settings-presence-nobody"), checked: true });
    for (let minute = 0; minute < 3; minute++) await tick();
    await waitFor(() => expect(nancy.getByText(t("people-presence-offline"))).toBeVisible());
  },
};

export const DeclineAndBlock: Story = {
  play: async context => {
    const { userEvent } = context;
    const { t, pane, send, respond } = steps(context);
    await send("nancy", "sluggo");
    const nancy = await pane("nancy");
    await userEvent.click(nancy.getByRole("tab", { name: t("requests-list-title") }));
    const outgoing = within(await nancy.findByRole("article", {
      name: t("requests-card-outgoing", { name: people.sluggo.name }),
    }));
    await expect(outgoing.getByText(t("requests-status-pending"))).toBeVisible();
    await respond("nancy", "sluggo", "decline");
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
    const { t, pane } = steps(context);
    const fritzi = await pane("fritzi");
    await userEvent.click(fritzi.getByRole("tab", { name: t("profile-view-title") }));
    const key = fritzi.getByTitle(cast.fritzi.key);
    await expect(key).toBeVisible();
    await expect(key).toHaveTextContent(/^ed25519-v1:7d7…13c4bf$/);
    const body = fritzi.getByRole("tabpanel");
    await expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    await expect(fritzi.getByRole("button", { name: t("panel-copy-peer-id") })).toBeVisible();
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-edit") }));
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
    await userEvent.click(fritzi.getByRole("tab", { name: t("friends-list-title") }));
    await userEvent.click(fritzi.getByRole("tab", { name: t("profile-view-title") }));
    await expect(fritzi.getByText(updatedName)).toBeVisible();
  },
};
