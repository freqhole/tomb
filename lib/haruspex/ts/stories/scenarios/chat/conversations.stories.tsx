import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import { ConversationsScenario, friendSamples, groupSample, longSample } from "./conversations-scenario";

type Args = Parameters<typeof ConversationsScenario>[0];

const meta = {
  title: "Scenarios/Chat/Conversations",
  parameters: {
    docs: { description: { story: "nancy's conversations: people and groups, most recent first, with the latest message and the unread count. a row opens the conversation in its place; the back control returns to the list. replies and reactions are faked in the story." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage", "peer.reactions"] },
  },
  decorators: [Story => <div style={{ "max-inline-size": "28rem", "--hx-chat-thread-height": "min(24rem, 55dvh)" }}><Story /></div>],
  args: { samples: [...friendSamples, groupSample] },
  render: args => <ConversationsScenario {...args} />,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = {
  name: "conversation list",
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const rows = canvas.getAllByRole("button").filter(row => row.classList.contains("hx-chat-conversation"));
    await expect(rows[0]).toHaveTextContent("record club");
    await userEvent.click(canvas.getByRole("button", { name: /sluggo/ }));
    const thread = within(canvas.getByRole("region", { name: "sluggo" }));
    await expect(thread.getByRole("heading", { name: /sluggo/ })).toBeVisible();
    await userEvent.type(thread.getByRole("textbox", { name: "message" }), "see you at six{Enter}");
    await expect(await thread.findByText("sounds good, see you there")).toBeVisible();
    await userEvent.click(thread.getByRole("button", { name: t("chat-conversations-back") }));
    await expect(canvas.getByRole("button", { name: /sluggo/ })).toHaveTextContent("sounds good, see you there");
    await expect(canvas.getByRole("button", { name: /sluggo/ })).not.toHaveTextContent(/unread/);
  },
};

export const OneToOne: Story = {
  name: "one-to-one",
  args: { open: "sluggo" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const view = canvas.getByRole("region", { name: "sluggo" });
    await expect(view.querySelectorAll(".hx-chat-view__bar button")).toHaveLength(1);
    await expect(within(view).getByRole("textbox", { name: "message" })).toBeVisible();
  },
};

export const Group: Story = {
  name: "group",
  args: { open: "record-club" },
  play: async ({ canvasElement }) => {
    const view = within(within(canvasElement).getByRole("region", { name: "record club" }));
    const header = view.getByRole("button", { name: /record club/ });
    await userEvent.click(header);
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(view.getByText("trading records every thursday")).toBeVisible();
  },
};

export const Blocked: Story = {
  name: "blocked",
  args: { open: "butch" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/butch has blocked nancy/)).toBeVisible();
    await expect(canvas.queryByRole("textbox", { name: "message" })).not.toBeInTheDocument();
  },
};

export const Empty: Story = {
  name: "empty",
  args: { samples: [] },
  play: async ({ canvasElement, globals }) => {
    await expect(within(canvasElement).getByText(storyTranslator(globals.locale)("chat-conversations-empty"))).toBeVisible();
  },
};

export const LongThread: Story = {
  name: "long thread",
  args: { samples: [longSample], open: "sluggo" },
  parameters: { docs: { description: { story: "400 messages with sluggo; the thread shows the latest 50 and loads older ones a page at a time as it scrolls up." } } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(/\(400\)$/)).toBeVisible();
    await waitFor(() => expect(canvasElement.querySelectorAll("[data-message-id]").length).toBeLessThanOrEqual(50));
  },
};
