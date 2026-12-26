import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import {
  ConversationsScenario,
  friendSamples,
  groupSample,
  longSample,
} from "./conversations-scenario";

type Args = Parameters<typeof ConversationsScenario>[0];

const meta = {
  title: "Scenarios/Chat/Conversations",
  parameters: {
    docs: {
      description: {
        story:
          "nancy's conversations: people and groups, most recent first, with the latest message and the unread count. a row opens the conversation in its place; the back control returns to the list. replies and reactions are faked in the story.",
      },
    },
    haruspex: { flow: "F6", needs: ["peer.sendMessage", "peer.reactions"] },
  },
  decorators: [
    (Story) => (
      <div style={{ "max-inline-size": "28rem", "--hx-chat-thread-height": "min(24rem, 55dvh)" }}>
        <Story />
      </div>
    ),
  ],
  args: { samples: [...friendSamples, groupSample], onNew: fn() },
  render: (args) => <ConversationsScenario {...args} />,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = {
  name: "conversation list",
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const rows = canvas.getAllByRole("listitem");
    await expect(rows[0]).toHaveTextContent("record club");
    await expect(
      within(rows[0]!).getByRole("button", {
        name: `record club ${t("chat-conversations-unread", { count: 3 })}`,
      }),
    ).toBeVisible();
    await expect(within(rows[0]!).getByText("3", { exact: true })).toBeVisible();
    await expect(
      within(rows[1]!).getByRole("button", {
        name: `sluggo ${t("chat-conversations-unread", { count: 2 })}`,
      }),
    ).toBeVisible();
    rows[0]!.focus();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    const thread = within(canvas.getByRole("region", { name: "sluggo" }));
    await expect(thread.getByRole("heading", { name: /sluggo/ })).toBeVisible();
    await userEvent.type(thread.getByRole("textbox", { name: "message" }), "see you at six{Enter}");
    await expect(await thread.findByText("sounds good, see you there")).toBeVisible();
    await userEvent.click(thread.getByRole("button", { name: t("chat-conversations-back") }));
    const row = canvas.getAllByRole("button", { name: "sluggo" }).find(button => button.hasAttribute("data-row-trigger"));
    await expect(row).toHaveAccessibleDescription("sounds good, see you there");
    await userEvent.click(canvas.getByRole("button", { name: t("chat-conversations-new") }));
    const picker = within(canvas.getByRole("list", { name: "people" }));
    await userEvent.type(canvas.getByRole("searchbox", { name: "search people" }), "fri");
    await expect(picker.queryByRole("button", { name: "sluggo" })).not.toBeInTheDocument();
    await userEvent.click(picker.getByRole("button", { name: "fritzi" }));
    await expect(canvas.getByRole("region", { name: "fritzi" })).toBeVisible();
  },
};

export const OneToOne: Story = {
  name: "one-to-one",
  args: { open: "sluggo" },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const view = within(canvas.getByRole("region", { name: "sluggo" }));
    await expect(view.getByRole("heading", { name: "sluggo" })).toBeVisible();
    await expect(view.getByRole("button", { name: t("chat-conversations-back") })).toBeVisible();
    await expect(view.getByRole("textbox", { name: "message" })).toBeVisible();
  },
};

export const Group: Story = {
  name: "group",
  args: { open: "record-club" },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const view = within(within(canvasElement).getByRole("region", { name: "record club" }));
    const header = view.getByRole("button", { name: t("group-member-count", { count: 5 }) });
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
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    await expect(canvas.getByText(t("chat-conversations-empty"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("chat-conversations-start") }));
    await expect(canvas.getByRole("list", { name: "people" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "back to chats" }));
    await expect(canvas.getByText(t("chat-conversations-empty"))).toBeVisible();
  },
};

export const LongThread: Story = {
  name: "long thread",
  args: { samples: [longSample], open: "sluggo" },
  parameters: {
    docs: {
      description: {
        story:
          "400 messages with sluggo; the thread shows the latest 50 and loads older ones a page at a time as it scrolls up.",
      },
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const history = canvas.getByRole("region", {
      name: storyTranslator(globals.locale)("chat-history"),
    });
    await expect(await canvas.findByText(/\(400\)$/)).toBeVisible();
    const before = history.scrollHeight;
    history.scrollTop = 0;
    await waitFor(() => expect(history.scrollHeight).toBeGreaterThan(before));
    await expect(history.querySelectorAll("[data-message-id]").length).toBeLessThanOrEqual(50);
  },
};
