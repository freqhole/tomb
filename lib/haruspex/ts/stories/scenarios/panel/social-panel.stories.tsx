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

function LiveStage(props: { world: World }) {
  const t = useT();
  onCleanup(() => {
    void Promise.all(names.map(name => props.world.peers[name].close()))
      .catch(cause => console.error("could not close panel story peers", cause));
  });
  return (
    <Stage ariaLabel={t("panel-stage")}>
      <For each={names}>{name => <Pane cast={name}><SocialPanel peer={props.world.peers[name]} /></Pane>}</For>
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
  const pane = async (name: Name) => within(await within(canvasElement).findByRole("region", {
    name: t("panel-region", { name: people[name].name }),
  }));
  const send = async (from: Name, to: Name) => {
    const sender = await pane(from);
    await userEvent.click(sender.getByRole("button", { name: t("friends-add-title") }));
    await userEvent.type(sender.getByRole("textbox", { name: t("friends-add-their-id") }), cast[to].key);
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
    const bio = "keeps the neighborhood tape library";
    const field = fritzi.getByRole("textbox", { name: t("profile-bio") });
    await userEvent.clear(field);
    await userEvent.type(field, bio);
    await userEvent.click(fritzi.getByRole("button", { name: t("profile-save") }));
    await expect(await fritzi.findByText(bio)).toBeVisible();
    await userEvent.click(fritzi.getByRole("tab", { name: t("friends-list-title") }));
    await userEvent.click(fritzi.getByRole("tab", { name: t("profile-view-title") }));
    await expect(fritzi.getByRole("textbox", { name: t("profile-bio") })).toHaveValue(bio);
  },
};
