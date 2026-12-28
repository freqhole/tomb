import { IdentityMove, type IdentityMoveView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { moveSummary } from "./fixtures";

type MoveArgs = Parameters<typeof IdentityMove>[0];
const move = (side: IdentityMoveView["side"], status: IdentityMoveView["status"]) => ({ model: { ...moveSummary, side, status } });

const meta = {
  title: "Components/Devices/Link an identity",
  component: IdentityMove,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F17", needs: ["peer.identityMove"] } },
  args: { ...move("source", "review"), onDecision: fn() },
} satisfies Meta<MoveArgs>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  "review on phone": { caption: "the phone with the fresh identity reviews what moves.", args: {} },
  "review on laptop": { caption: "the laptop with the existing identity reviews the same move.", args: move("destination", "review") },
  waiting: { caption: "one side agreed and waits for the other.", args: move("source", "waiting") },
  linked: { caption: "both sides agreed; the identities are linked.", args: move("source", "linked") },
  declined: { caption: "one side declined; nothing moved.", args: move("source", "declined") },
} satisfies Record<string, { caption: string; args: Partial<MoveArgs> }>;

export const States: Story = statesStory(states, (args: MoveArgs) => <IdentityMove {...args} />);
