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
    docs: { description: { component: "puts incoming requests ahead of your own and shows the supplied pending count. accepted and declined requests wait behind a show handled toggle; chips narrow to incoming, my requests or expired." } },
    haruspex: { flow: "F3", matrix: [6] },
  },
} satisfies Meta<typeof RequestList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IncomingAndOutcomes: Story = {
  name: "incoming and my outcomes",
  parameters: { docs: { description: { story: "the badge counts pending incoming requests. fritzi's accepted request is handled, so it waits behind the toggle." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(sluggo.name)).toBeVisible();
    await expect(canvas.queryByText(fritzi.name)).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: t("requests-list-show-handled", { count: 1 }) }));
    await expect(await canvas.findByText(fritzi.name)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("requests-list-hide-handled") }));
    await expect(canvas.queryByText(fritzi.name)).toBeNull();
  },
};

export const Filtered: Story = {
  name: "filtered",
  args: { model: mixed },
  parameters: { docs: { description: { story: "two pending incoming requests, one declined, one accepted and one expired. the chips narrow the list; pressing a chosen chip again clears it." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const chips = within(canvas.getByRole("group", { name: t("requests-list-filter") }));
    const expired = chips.getByRole("button", { name: new RegExp(`^${t("requests-status-expired")}`) });
    await userEvent.click(expired);
    await expect(await canvas.findByText(rollo.name)).toBeVisible();
    await expect(canvas.queryByText(sluggo.name)).toBeNull();
    const incoming = chips.getByRole("button", { name: new RegExp(`^${t("requests-list-incoming")}`) });
    await userEvent.click(incoming);
    await expect(await canvas.findByText(irma.name)).toBeVisible();
    await expect(canvas.queryByText(rollo.name)).toBeNull();
    await userEvent.click(incoming);
    await expect(incoming).toHaveAttribute("aria-pressed", "false");
    await expect(await canvas.findByText(rollo.name)).toBeVisible();
  },
};

export const Empty: Story = {
  name: "empty",
  args: { model: { pendingCount: 0, incoming: [], outgoing: [] } },
  parameters: { docs: { description: { story: "when there are no requests or outcomes, the empty state replaces both sections." } } },
};
