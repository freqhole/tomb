import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { buildWorld, cast, settleScenario, type SeededWorld } from "@freqhole/haruspex/testing";
import { createManagedSeal, createMemorySealStore, type ManagedSeal } from "@freqhole/haruspex/seal";
import { sha256 } from "@noble/hashes/sha256.js";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Scenarios/Friends/Unfriend",
  parameters: {
    docs: { description: { story: "rollo removes nancy and keeps the box \"also delete our conversation\" checked: the conversation leaves his side. nancy gets no pop-up; rollo leaves her friends, and their conversation stays under conversations with a quiet \"you're no longer friends\" line and no way to send. when they become friends again the same conversation continues under \"you're friends again\"." } },
    haruspex: { flow: "F4", needs: ["peer.friendManagement", "peer.chatHistory"] },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

async function loadUnfriend() {
  const names = ["nancy", "rollo"] as const;
  const seals = new Map<string, ManagedSeal>();
  let world: SeededWorld | undefined;
  const close = async () => {
    try {
      await Promise.all(Object.values(world?.peers ?? {}).map(peer => peer.close()));
    } finally {
      for (const seal of seals.values()) seal.free();
    }
  };
  try {
    for (const name of names) seals.set(name, await createManagedSeal({
      store: createMemorySealStore(), me: { seed: sha256(`haruspex-cast:${name}`), identity: cast[name].key },
    }));
    world = await buildWorld(names, { peerOptions: name => ({ chat: { seal: seals.get(name)! } }) });
    // the seeded conversation is dated after the world's start; begin once it has happened.
    world.clock.advance(60 * 60_000);
    return { world, close };
  } catch (error) {
    await close();
    throw error;
  }
}

type Loaded = Awaited<ReturnType<typeof loadUnfriend>>;

export const RemoveAndReturn: Story = {
  name: "remove, then friends again",
  loaders: [loadUnfriend],
  render: (_args, { loaded }) => {
    const { world, close } = loaded as Loaded;
    onCleanup(() => { void close().catch(error => console.error("could not close unfriend peers", error)); });
    return <Stage ariaLabel="rollo removes nancy">
      <Pane cast="rollo" name="rollo">
        <SocialPanel peer={world.peers.rollo} open chat="off" dismissOnClickOutside={false} Flyout={Flyout} />
      </Pane>
      <Pane cast="nancy" name="nancy">
        <SocialPanel peer={world.peers.nancy} open chat="tab" route={{ tab: "conversations" }} dismissOnClickOutside={false} Flyout={Flyout} />
      </Pane>
    </Stage>;
  },
  play: autoplay(async ({ canvasElement, globals, loaded }) => {
    const t = storyTranslator(globals.locale);
    const { world } = loaded as Loaded;
    const { nancy, rollo } = world.peers;
    const canvas = within(canvasElement);
    const remover = within(await canvas.findByRole("region", { name: t("panel-region", { name: "rollo" }) }));
    const other = within(await canvas.findByRole("region", { name: t("panel-region", { name: "nancy" }) }));

    const card = await remover.findByText("nancy", { selector: ".hx-people-row__name strong" });
    await userEvent.click(card.closest('[role="listitem"]')!.querySelector<HTMLElement>("[data-row-trigger]")!);
    await userEvent.click(await remover.findByRole("button", { name: t("friends-detail-remove") }));
    await expect(remover.getByRole("checkbox", { name: t("friends-detail-also-delete-chat") })).toBeChecked();
    await userEvent.click(remover.getByRole("button", { name: t("friends-detail-remove-confirm") }));
    await settleScenario(world.env);
    // the remover's copy of the conversation is gone; nothing is left to show.
    await waitFor(async () => expect((await rollo.snapshot()).chat.threads
      .find(thread => thread.members.some(member => member.id === cast.nancy.key))?.lastMessage).toBeUndefined());

    await waitFor(async () => expect((await nancy.snapshot()).friends.groups.flatMap(group => group.friends)
      .map(friend => friend.person.id)).not.toContain(cast.rollo.key));
    await expect(other.queryByRole("dialog")).toBeNull();
    const conversation = await waitFor(() => {
      const row = other.getAllByRole("button", { name: /^rollo/ }).find(button => button.hasAttribute("data-row-trigger"));
      if (!row) throw new Error("conversation row missing");
      return row;
    });
    await userEvent.click(conversation);
    await expect(await other.findByText(t("chat-friendship-ended"))).toBeVisible();
    await expect(await other.findByText(t("chat-seal-not-friends"))).toBeVisible();

    expect(await rollo.addFriend(cast.nancy.key)).toEqual({ ok: true });
    await settleScenario(world.env);
    const request = (await nancy.snapshot()).requests.incoming.find(item => item.person.id === cast.rollo.key && item.status === "pending")!;
    expect(await nancy.respondToRequest(request.id, "accept")).toEqual({ ok: true });
    await settleScenario(world.env);
    await expect(await other.findByText(t("chat-friendship-again"))).toBeVisible();
    await expect(other.getByText(t("chat-friendship-ended"))).toBeVisible();
  }),
};
