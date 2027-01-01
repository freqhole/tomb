import { parseScenario, cast, type DeclaredScenario } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn } from "storybook/test";
import clockJump from "../../../../rust/fixtures/scenarios/clock-jump-sends-one-round.json?raw";
import duplicates from "../../../../rust/fixtures/scenarios/duplicate-copies-deduped.json?raw";
import offlineRequest from "../../../../rust/fixtures/scenarios/offline-request-via-relay.json?raw";
import cannotForge from "../../../../rust/fixtures/scenarios/relay-cannot-forge.json?raw";
import stranger from "../../../../rust/fixtures/scenarios/relay-refuses-stranger.json?raw";
import secondRelay from "../../../../rust/fixtures/scenarios/second-relay-delivers-when-first-is-gone.json?raw";
import { ReplayStage } from "./replay-stage";
import { replayStory, trace } from "./replay-story";

const meta = {
  title: "Scenarios/Network/Relay replay",
  parameters: {
    docs: { description: { component: "replay shared scenarios on real peers with loopback transport and memory stores. reset builds a fresh world; nothing persists. the play check steps the fixture, verifies its outcome, then resets for exploration. extra clock jumps are exploratory and may change fixture outcomes." } },
    haruspex: { flow: "F3" },
  },
  argTypes: { scenario: { control: false } },
  args: { onPlay: fn(), onPause: fn(), onStep: fn(), onReset: fn(), onAdvance: fn() },
  render: args => <ReplayStage scenario={args.scenario} controls={args} />,
} satisfies Meta<{ scenario: DeclaredScenario } & Parameters<typeof ReplayStage>[0]["controls"]>;

export default meta;
type Story = StoryObj<typeof meta>;

function replay(raw: string, check: (root: HTMLElement) => void, isolateSender = false): Story {
  const parsed = parseScenario(JSON.parse(raw));
  return replayStory(isolateSender ? {
    ...parsed,
    steps: parsed.steps.flatMap(step => "online" in step && step.online === "sluggo" ? [{ offline: "nancy" as const }, step] : [step]),
  } : parsed, check);
}

const emittedBy = (name: keyof typeof cast) => `[data-peer="${cast[name].key}"]`;

export const OfflineRequestViaRelay = replay(offlineRequest, root => {
  expect(trace(root, "taken", emittedBy("rollo"))).toHaveLength(2);
});
export const RelayRefusesStranger = replay(stranger, root => {
  expect(trace(root, "handed_to_relay", '[data-result="refused"]')).toHaveLength(1);
  expect(trace(root, "held")).toHaveLength(0);
}, true);
export const RelayCannotForge = replay(cannotForge, root => {
  // the hub's own delivery and sluggo's pull can both offer the one forged item; each is dropped.
  const drops = Array.from(trace(root, "dropped", `${emittedBy("sluggo")}[data-result="friend_proof_invalid"]`));
  expect(drops.length).toBeGreaterThan(0);
  const items = new Set(drops.map(drop => drop.querySelector("[data-item]")?.getAttribute("data-item")));
  expect([...items]).toEqual([expect.any(String)]);
}, true);
export const SecondRelayDelivers = replay(secondRelay, root => {
  expect(trace(root, "taken", emittedBy("fritzi"))).toHaveLength(1);
  expect(trace(root, "taken", emittedBy("rollo"))).toHaveLength(0);
});
export const ClockJumpSendsOneRound = replay(clockJump, root => {
  expect(trace(root, "expired", emittedBy("nancy"))).toHaveLength(1);
});
export const DuplicateCopiesDeduped = replay(duplicates, root => {
  const item = (relay: "rollo" | "fritzi") => trace(root, "taken", emittedBy(relay))[0]?.querySelector("[data-item]")?.getAttribute("data-item");
  expect(item("rollo")).toBeTruthy();
  expect(item("rollo")).toBe(item("fritzi"));
});
