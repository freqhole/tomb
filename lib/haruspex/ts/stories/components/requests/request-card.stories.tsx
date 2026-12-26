import { RequestCard, type FriendRequestView } from "@freqhole/haruspex/solid/ui";
import { buildScenarioWorld, expectScenarioPasses, parseScenario, runScenario } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import requestApps from "../../../../rust/fixtures/scenarios/peer-finish/friend-request-apps-direct-only.json?raw";
// eslint-disable-next-line no-restricted-imports -- seed the live test store without crossing source/dist identity types.
import { createSocialInboxStore } from "../../../src/inbox/index.js";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";

const person = people.sluggo;
const incoming = { id: "request-1", direction: "incoming", status: "pending", person, introduction: "hello, fritzi suggested we connect.", mutualFriends: ["fritzi", "rollo"] } satisfies FriendRequestView;
const outgoing = { id: "request-2", direction: "outgoing", status: "pending", person } satisfies FriendRequestView;

const meta = {
  title: "Components/Requests/Request card",
  component: RequestCard,
  tags: ["autodocs"],
  args: { request: incoming, onAction: fn() },
  parameters: {
    docs: { description: { component: "shows a request and its supplied outcome. only pending incoming requests expose response actions." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
} satisfies Meta<typeof RequestCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingPending: Story = {
  name: "incoming pending",
  parameters: {
    docs: { description: { story: "an introduction and mutual friends help you decide whether to accept, decline, block or ignore." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.ignoreRequest"] },
  },
};
export const IncomingAccepted: Story = {
  name: "incoming accepted",
  args: { request: { ...incoming, status: "accepted" } },
  parameters: { docs: { description: { story: "the request was accepted and no longer needs an action." } } },
};
export const IncomingDeclined: Story = {
  name: "incoming declined",
  args: { request: { ...incoming, status: "declined" } },
  parameters: { docs: { description: { story: "you declined the incoming request." } } },
};
export const IncomingBlocked: Story = {
  name: "incoming blocked",
  args: { request: { ...incoming, status: "blocked" } },
  parameters: { docs: { description: { story: "you blocked the sender from the request." } } },
};
export const IncomingIgnored: Story = {
  name: "incoming ignored",
  args: { request: { ...incoming, status: "ignored" } },
  parameters: { docs: { description: { story: "you dismissed the request without accepting or declining it." } } },
};
export const OutgoingPending: Story = {
  name: "outgoing pending",
  args: { request: outgoing },
  parameters: { docs: { description: { story: "the recipient has not responded yet." } } },
};
export const OutgoingAccepted: Story = {
  name: "outgoing accepted",
  args: { request: { ...outgoing, status: "accepted" } },
  parameters: { docs: { description: { story: "the recipient accepted your request." } } },
};
export const OutgoingDeclined: Story = {
  name: "outgoing declined",
  args: { request: { ...outgoing, status: "declined" } },
  parameters: { docs: { description: { story: "the recipient declined your request." } } },
};
export const OutgoingExpired: Story = {
  name: "outgoing expired",
  args: { request: { ...outgoing, status: "expired" } },
  parameters: {
    docs: { description: { story: "the request expired before a response; resending is not available yet." } },
    haruspex: { flow: "F3", matrix: [6], needs: ["peer.resendRequest"] },
  },
};
export const OutgoingQueuedOffline: Story = {
  name: "outgoing queued offline",
  args: { request: { ...outgoing, status: "queued offline" } },
  parameters: {
    docs: { description: { story: "the request is waiting for a connection before it can be sent." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
};

export const LiveSharedAppHints: Story = {
  loaders: [async () => {
    const scenario = parseScenario(JSON.parse(requestApps));
    const world = buildScenarioWorld(scenario);
    try {
      for (const name of scenario.cast) {
        const registry = createSocialInboxStore(world.stores[name]);
        for (const [app, displayName] of Object.entries(scenario.peers?.[name]?.apps ?? {})) {
          const result = await registry.registerApp({ app, name: displayName, kinds: [], version: 1 });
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
