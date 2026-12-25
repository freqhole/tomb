import { RequestList, type FriendRequestListViewModel } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";

const { sluggo, fritzi, rollo, butch, irma } = people;
const model: FriendRequestListViewModel = {
  pendingCount: 1,
  incoming: [{ id: "incoming-1", direction: "incoming", status: "pending", person: sluggo, introduction: "let's connect!", mutualFriends: ["rollo"] }],
  outgoing: [{ id: "outgoing-1", direction: "outgoing", status: "accepted", person: fritzi }],
};

const mixed: FriendRequestListViewModel = {
  pendingCount: 2,
  incoming: [
    { id: "incoming-1", direction: "incoming", status: "pending", person: sluggo, introduction: "let's connect!", mutualFriends: ["rollo"] },
    { id: "incoming-2", direction: "incoming", status: "pending", person: irma, introduction: "record club next week?" },
    { id: "incoming-3", direction: "incoming", status: "declined", person: butch },
  ],
  outgoing: [
    { id: "outgoing-1", direction: "outgoing", status: "accepted", person: fritzi },
    { id: "outgoing-2", direction: "outgoing", status: "expired", person: rollo },
  ],
};

const meta = {
  title: "Components/Requests/Request list",
  component: RequestList,
  tags: ["autodocs"],
  args: { model, onAction: fn() },
  parameters: {
    docs: { description: { component: "one newest-first list of incoming and sent requests with the supplied pending count. pills narrow the list and the resolved pill shows finished requests." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
} satisfies Meta<typeof RequestList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingAndOutcomes: Story = {
  name: "incoming and my outcomes",
  parameters: { docs: { description: { story: "the badge counts pending incoming requests. fritzi's accepted request is resolved, so it waits behind the resolved pill." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(sluggo.name)).toBeVisible();
    await expect(canvas.queryByText(fritzi.name)).toBeNull();
    const resolved = canvas.getByRole("button", { name: new RegExp(`^${t("requests-list-resolved")}`) });
    await userEvent.click(resolved);
    await expect(await canvas.findByText(fritzi.name)).toBeVisible();
    await userEvent.click(resolved);
    await expect(canvas.queryByText(fritzi.name)).toBeNull();
  },
};

export const Filtered: Story = {
  name: "filtered",
  args: { model: mixed },
  parameters: { docs: { description: { story: "two pending incoming requests, one declined, one accepted and one expired, in one list. pills narrow it by kind and the resolved pill brings back finished requests; pressing a pill again clears it." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const pills = within(canvas.getByRole("group", { name: t("requests-list-filter") }));
    await expect(canvas.queryByText(rollo.name)).toBeNull();
    const resolved = pills.getByRole("button", { name: new RegExp(`^${t("requests-list-resolved")}`) });
    await userEvent.click(resolved);
    await expect(await canvas.findByText(rollo.name)).toBeVisible();
    await expect(canvas.getByText(sluggo.name)).toBeVisible();
    const incoming = pills.getByRole("button", { name: new RegExp(`^${t("requests-list-incoming")}`) });
    await userEvent.click(incoming);
    await expect(await canvas.findByText(butch.name)).toBeVisible();
    await expect(canvas.queryByText(rollo.name)).toBeNull();
    await userEvent.click(incoming);
    await expect(incoming).toHaveAttribute("aria-pressed", "false");
    await expect(await canvas.findByText(rollo.name)).toBeVisible();
  },
};

export const WithOtherEntries: Story = {
  name: "with other entries",
  args: {
    extras: [{
      kind: "shares",
      label: "shares",
      entries: [{ id: "share-1", at: 2, render: () => <p>a mix from rollo</p> }],
    }],
  },
  parameters: { docs: { description: { story: "hosts mix their own entries, such as group invitations or shares, into the same list; each kind adds a pill." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const pills = within(canvas.getByRole("group", { name: t("requests-list-filter") }));
    await userEvent.click(pills.getByRole("button", { name: /^shares/ }));
    await expect(await canvas.findByText("a mix from rollo")).toBeVisible();
    await expect(canvas.queryByText(sluggo.name)).toBeNull();
  },
};

export const Empty: Story = {
  name: "empty",
  args: { model: { pendingCount: 0, incoming: [], outgoing: [] } },
  parameters: { docs: { description: { story: "when there are no requests or outcomes, the empty state replaces the list." } } },
};
