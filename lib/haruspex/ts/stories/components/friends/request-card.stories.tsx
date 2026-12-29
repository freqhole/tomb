import { RequestCard, type FriendRequestView, type RequestCardProps } from "@freqhole/haruspex/solid/ui";
import { buildScenarioWorld, expectScenarioPasses, parseScenario, runScenario } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import requestApps from "../../../../rust/fixtures/scenarios/peer-finish/friend-request-apps-direct-only.json?raw";
// eslint-disable-next-line no-restricted-imports -- seed the live test store without crossing source/dist identity types.
import { createSocialInboxStore } from "../../../src/inbox/index.js";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { statesStory } from "../../_support/states";

const person = people.sluggo;
const incoming = { id: "request-1", direction: "incoming", status: "pending", person, introduction: "hello, fritzi suggested we connect.", mutualFriends: ["fritzi", "rollo"] } satisfies FriendRequestView;
const outgoing = { id: "request-2", direction: "outgoing", status: "pending", person } satisfies FriendRequestView;

const meta = {
  title: "Components/Friends/Request card",
  component: RequestCard,
  tags: ["autodocs"],
  args: { request: incoming, onAction: fn() },
  parameters: {
    docs: { description: { component: "shows a request and its supplied outcome. only pending incoming requests expose response actions." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.ignoreRequest", "peer.resendRequest"] },
  },
} satisfies Meta<typeof RequestCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "an introduction and mutual friends help you decide whether to accept, decline, block or ignore." } } },
};

const states = {
  "incoming pending": { caption: "an introduction and mutual friends help you decide whether to accept, decline, block or ignore.", args: {} },
  "incoming accepted": { caption: "the request was accepted and no longer needs an action.", args: { request: { ...incoming, status: "accepted" } } },
  "incoming declined": { caption: "you declined the incoming request.", args: { request: { ...incoming, status: "declined" } } },
  "incoming blocked": { caption: "you blocked the sender from the request.", args: { request: { ...incoming, status: "blocked" } } },
  "incoming ignored": { caption: "you dismissed the request without accepting or declining it.", args: { request: { ...incoming, status: "ignored" } } },
  "outgoing pending": { caption: "the recipient has not responded yet.", args: { request: outgoing } },
  "outgoing accepted": { caption: "the recipient accepted your request.", args: { request: { ...outgoing, status: "accepted" } } },
  "outgoing declined": { caption: "the recipient declined your request.", args: { request: { ...outgoing, status: "declined" } } },
  "outgoing expired": { caption: "the request expired before a response; resending is not available yet.", args: { request: { ...outgoing, status: "expired" } } },
  "outgoing queued offline": { caption: "the request is waiting for a connection before it can be sent.", args: { request: { ...outgoing, status: "queued offline" } } },
} satisfies Record<string, { caption: string; args: Partial<RequestCardProps> }>;

export const States: Story = statesStory(states, (args: RequestCardProps) => <RequestCard {...args} />);

export const LiveSharedAppHints: Story = {
  loaders: [async () => {
    const scenario = parseScenario(JSON.parse(requestApps));
    const world = buildScenarioWorld(scenario);
    try {
      for (const name of scenario.cast) {
        const registry = createSocialInboxStore(world.stores[name]);
        for (const [app, displayName] of Object.entries(scenario.peers?.[name]?.apps ?? {})) {
          const name = typeof displayName === "string" ? displayName : displayName.name;
          const result = await registry.registerApp({
            app, name, kinds: [], version: 1,
          });
          if (!result.ok) throw new Error(`could not register ${app}: ${result.error.kind}`);
        }
      }
      expectScenarioPasses(await runScenario(scenario, world.env));
      return { requests: (await world.peers.sluggo.snapshot()).requests.incoming };
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  }],
  render: (_args, { loaded }) => <>{(loaded.requests as FriendRequestView[]).map(request => <RequestCard request={request} />)}</>,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const direct = await canvas.findByRole("article", { name: /fritzi/ });
    await expect(direct).toHaveTextContent("shared apps (unverified)");
    await expect(Array.from(direct.querySelectorAll('[data-hxp="badge"]')).map(chip => chip.textContent))
      .toEqual(["Zulu", "alpha", "alpha", t("requests-card-apps-more", { count: 1 })]);
    await expect(canvas.getByRole("article", { name: /nancy/ })).not.toHaveTextContent("shared apps");
  },
};
