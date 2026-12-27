import { cast, parseScenario, settleScenario } from "@freqhole/haruspex/testing";
import { createManagedSeal, createMemorySealStore, type ManagedSeal } from "@freqhole/haruspex/seal";
import { sha256 } from "@noble/hashes/sha256.js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, waitFor } from "storybook/test";
import { closeSocialScenarioWorld, createSocialScenarioWorld } from "../friends/scenario-world";
import { ReplayStage } from "./replay-stage";

const meta = {
  title: "Scenarios/Network/Personas",
  parameters: { haruspex: { flow: "personas" } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const scenario = parseScenario({
  name: "persona accepts a request",
  cast: ["butch", "nancy"],
  steps: [
    { peer: "butch", do: "addFriend", args: { to: "nancy" } },
    { settle: true },
    { peer: "nancy", expect: { requests: { incoming: [{ from: "butch", status: "accepted" }] } } },
  ],
});

export const RequestReplay: Story = {
  render: () => <ReplayStage scenario={scenario} personaModes={{ nancy: "persona" }}
    controls={{ onPlay: fn(), onPause: fn(), onStep: fn(), onReset: fn(), onAdvance: fn() }} />,
  play: async ({ canvasElement, userEvent }) => {
    const step = canvasElement.querySelector<HTMLButtonElement>('[name="step"]')!;
    const progress = canvasElement.querySelector("[data-step]")!;
    for (let index = 1; index <= scenario.steps.length; index++) {
      await waitFor(() => expect(step).toBeEnabled());
      await userEvent.click(step);
      await waitFor(() => expect(progress).toHaveAttribute("data-step", String(index)));
      expect(canvasElement.querySelector(".hx-network__error")).toBeNull();
    }
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('[name="reset"]')!);
    await waitFor(() => expect(progress).toHaveAttribute("data-step", "0"));
  },
};

export const RequestPolicies: Story = {
  tags: ["!dev"],
  render: () => <></>,
  play: async () => {
    for (const [name, expected] of [
      ["nancy", "accepted"], ["rollo", "declined"], ["fritzi", "pending"], ["sluggo", "delayed"],
    ] as const) {
      const world = await createSocialScenarioWorld("empty", [], undefined, { [name]: "persona" });
      try {
        expect((await world.peers.butch.addFriend(cast[name].key)).ok).toBe(true);
        await settleScenario(world.env);
        const status = async () => (await world.peers[name].snapshot()).requests.incoming
          .find(request => request.person.id === cast.butch.key)?.status;
        if (expected === "delayed") {
          await waitFor(async () => expect(await status()).toBe("pending"));
          world.clock.advance(29_999);
          await settleScenario(world.env);
          expect(await status()).toBe("pending");
          world.clock.advance(1);
          await waitFor(async () => expect(await status()).toBe("declined"));
        } else {
          await waitFor(async () => expect(await status()).toBe(expected));
          if (expected === "pending") {
            world.clock.advance(60_000);
            await settleScenario(world.env);
            expect(await status()).toBe("pending");
          }
        }
      } finally {
        await closeSocialScenarioWorld(world);
      }
      expect(world.clock.pendingCount()).toBe(0);
    }
    const old = await createSocialScenarioWorld("empty", [], undefined, { sluggo: "persona" });
    expect((await old.peers.butch.addFriend(cast.sluggo.key)).ok).toBe(true);
    await settleScenario(old.env);
    await waitFor(async () => expect((await old.peers.sluggo.snapshot()).requests.incoming[0]?.status).toBe("pending"));
    await closeSocialScenarioWorld(old);
    const fresh = await createSocialScenarioWorld("empty", [], undefined, { sluggo: "persona" });
    try {
      old.clock.advance(30_000);
      expect(old.clock.pendingCount()).toBe(0);
      expect((await fresh.peers.sluggo.snapshot()).requests.incoming).toHaveLength(0);
    } finally {
      await closeSocialScenarioWorld(fresh);
    }
    expect(fresh.clock.pendingCount()).toBe(0);
  },
};

export const Commands: Story = {
  tags: ["!dev"],
  render: () => <></>,
  play: async () => {
    const seals = new Map<"nancy" | "sluggo", ManagedSeal>();
    let world: Awaited<ReturnType<typeof createSocialScenarioWorld>> | undefined;
    try {
      for (const name of ["nancy", "sluggo"] as const) {
        seals.set(name, await createManagedSeal({
          store: createMemorySealStore(), me: { seed: sha256(`haruspex-cast:${name}`), identity: cast[name].key },
        }));
      }
      world = await createSocialScenarioWorld("friends", [], name => {
        const seal = name === "nancy" || name === "sluggo" ? seals.get(name) : undefined;
        return seal ? { chat: { seal } } : {};
      }, { nancy: "persona" }, () => ({ owner: cast.sluggo.key }));
      const current = world;
      const opened = await current.peers.sluggo.chat.open(cast.nancy.key);
      if (!opened.ok) throw new Error(`could not open persona chat: ${opened.reason}`);
      const thread = opened.value;
      const command = async (text: string, confirmation: string) => {
        const sent = await current.peers.sluggo.chat.send(thread, { text });
        if (!sent.ok) throw new Error(`could not send persona command: ${sent.reason}`);
        await waitFor(async () => {
          const messages = await current.peers.sluggo.chat.messages(thread).before(undefined, 100);
          expect(messages.items.some(item => item.author === cast.nancy.key && item.text.includes(confirmation))).toBe(true);
        }, { timeout: 15_000 });
      };
      await command("/help", "/accept-next");
      await command("/mode noreply", "i switched to noreply");
      await command("/ignore-next", "i'll apply ignore-next");
      await command("/accept-next", "i'll apply accept-next");
      expect((await current.peers.fritzi.addFriend(cast.nancy.key)).ok).toBe(true);
      await waitFor(async () => {
        const requests = (await current.peers.nancy.snapshot()).requests.incoming;
        expect(requests.some(request => request.person.id === cast.fritzi.key && request.status === "accepted")).toBe(true);
      });
    } finally {
      if (world) await closeSocialScenarioWorld(world);
      for (const seal of seals.values()) seal.free();
    }
    expect(world?.clock.pendingCount()).toBe(0);
  },
};
