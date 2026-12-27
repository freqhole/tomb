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
      }, { nancy: "persona", fritzi: "persona" }, () => ({ owner: cast.sluggo.key }));
      const current = world;
      const nancy = current.personas?.get("nancy");
      if (!nancy) throw new Error("nancy persona engine did not start");
      const opened = await current.peers.sluggo.chat.open(cast.nancy.key);
      if (!opened.ok) throw new Error(`could not open persona chat: ${opened.reason}`);
      const thread = opened.value;
      const command = async (text: string, confirmation: string) => {
        expect(await nancy.runCommand(cast.sluggo.key, text)).toContain(confirmation);
      };
      const sendMessage = async (text: string, confirmation: string) => {
        const sent = await current.peers.sluggo.chat.send(thread, { text });
        if (!sent.ok) throw new Error(`could not send persona message: ${sent.reason}`);
        await waitFor(async () => {
          const messages = await current.peers.sluggo.chat.messages(thread).before(undefined, 100);
          expect(messages.items.some(item => item.author === cast.nancy.key && item.text.includes(confirmation))).toBe(true);
        }, { timeout: 15_000 });
      };
      await command("/help", "/accept-next");
      await sendMessage("could you help me?", "/cast");
      await command("/mode noreply", "i switched to noreply");
      await command("/ignore-next", "i'll apply ignore-next");
      await command("/accept-next", "i'll apply accept-next");
      await command("/who", "fritzi (mode cycle, friend requests never)");
      await command("/who", "rollo (mode noreply, friend requests decline)");
      await command("/send-request butch", "sent a friend request to butch");
      await settleScenario(current.env);
      await waitFor(async () => expect(
        (await current.peers.nancy.snapshot()).requests.outgoing
          .find(outgoing => outgoing.person.id === cast.butch.key)?.status,
      ).toBe("pending"));
      await command("/state", "state: mode noreply");
      for (const requester of ["butch", "irma", "rollo"] as const) {
        expect((await current.peers[requester].addFriend(cast.fritzi.key)).ok).toBe(true);
      }
      await waitFor(async () => {
        const requests = (await current.peers.fritzi.snapshot()).requests.incoming;
        expect(requests.filter(request => request.status === "pending")).toHaveLength(3);
      });
      await command("/cast fritzi requests", "pending friend requests");
      await command("/cast fritzi approve butch", "fritzi says: hi there! i approved 1 friend request");
      await command("/cast fritzi decline irma", "fritzi says: hi there! i declined 1 friend request");
      await command("/cast fritzi approve all", "fritzi says: hi there! i approved 1 friend request");
      await command("/cast unknown help", "i don't know that cast member");
      await command("/cast fritzi /mode noreply", "i don't understand that command");
      await settleScenario(current.env);
      await waitFor(async () => {
        const [butch, fritzi, rollo] = await Promise.all([
          current.peers.butch.snapshot(),
          current.peers.fritzi.snapshot(),
          current.peers.rollo.snapshot(),
        ]);
        expect(butch.requests.outgoing.find(request => request.person.id === cast.fritzi.key)?.status).toBe("accepted");
        expect(fritzi.requests.incoming.find(request => request.person.id === cast.irma.key)?.status).toBe("declined");
        expect(rollo.requests.outgoing.find(request => request.person.id === cast.fritzi.key)?.status).toBe("accepted");
      });
    } finally {
      if (world) await closeSocialScenarioWorld(world);
      for (const seal of seals.values()) seal.free();
    }
    expect(world?.clock.pendingCount()).toBe(0);
  },
};
