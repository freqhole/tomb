import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { createSignal } from "solid-js";
import { ConversationScenario, type ConversationArgs } from "./conversation-scenario";
import { GroupConversationScenario } from "./group-conversation-scenario";

const meta = {
  title: "Scenarios/Chat/Conversation",
  parameters: {
    docs: { description: { story: "nancy and sluggo in one conversation. send in either pane: the message shows as queued, then sent, then appears on the other side, and a read receipt comes back once that side is at the latest message. reactions show on both sides. the delivery is faked in the story." } },
    haruspex: { flow: "F6", needs: ["peer.sendMessage", "peer.reactions", "peer.chatDelivery", "peer.readMarkers"] },
  },
  args: {
    "nancy.composer.onDraftChange": fn(),
    "nancy.composer.onSend": fn(),
    "nancy.thread.onLoadOlder": fn(),
    "nancy.thread.onReadUpTo": fn(),
    "nancy.onReact": fn(),
    "nancy.onUnreact": fn(),
    "sluggo.composer.onDraftChange": fn(),
    "sluggo.composer.onSend": fn(),
    "sluggo.thread.onLoadOlder": fn(),
    "sluggo.thread.onReadUpTo": fn(),
    "sluggo.onReact": fn(),
    "sluggo.onUnreact": fn(),
  },
  render: args => <ConversationScenario args={args} />,
} satisfies Meta<ConversationArgs>;

export default meta;

const TYPED = "see you at six";

export const TwoSides: StoryObj<typeof meta> = {
  name: "two sides of a conversation",
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const pane = (name: string) => {
      const section = canvas.getByRole("heading", { level: 2, name }).parentElement;
      if (!section) throw new Error(`${name} pane missing`);
      return within(section);
    };
    const nancy = pane(people.nancy.name);
    const sluggo = pane(people.sluggo.name);

    await userEvent.type(nancy.getByRole("textbox", { name: t("chat-message") }), `${TYPED}{Enter}`);
    await expect(args["nancy.composer.onSend"]).toHaveBeenCalledWith(TYPED);

    const row = () => {
      const element = nancy.getByText(TYPED).closest<HTMLElement>("[data-message-id]");
      if (!element) throw new Error("sent row missing");
      return element;
    };
    await waitFor(() => expect(row().querySelector("[data-status]")?.getAttribute("data-status")).toBe("sent"), { timeout: 3000 });
    await waitFor(() => expect(sluggo.getByText(TYPED)).toBeInTheDocument(), { timeout: 3000 });
    await waitFor(() => expect(within(row()).getByText(t("chat-read-by", { name: people.sluggo.name }))).toBeInTheDocument(), { timeout: 3000 });
  },
};

const GROUP_TYPED = "who is bringing the deck?";

export const Group: StoryObj<typeof meta> = {
  name: "group conversation",
  parameters: {
    docs: { description: { story: "the record club group chat from nancy's side. send a message and, a moment later, someone in the club may reply, sometimes twice or with a picture, react to it, or stay quiet. the replies are faked in the story." } },
  },
  render: () => {
    const [status, setStatus] = createSignal("");
    return (
      <>
        <GroupConversationScenario onStatus={setStatus} />
        <p role="status" aria-label="demo activity" style={{ "font-family": "var(--hx-font)", color: "var(--hx-text-muted)" }}>{status()}</p>
      </>
    );
  },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: t("chat-message") }), `${GROUP_TYPED}{Enter}`);
    const row = () => {
      const element = canvas.getByText(GROUP_TYPED).closest<HTMLElement>("[data-message-id]");
      if (!element) throw new Error("sent row missing");
      return element;
    };
    await waitFor(() => expect(row().querySelector("[data-status]")?.getAttribute("data-status")).toBe("delivered"), { timeout: 3000 });
    await waitFor(() => expect(canvas.getByRole("status", { name: "demo activity" })).toHaveTextContent(/replied|reacted|nobody answered/), { timeout: 4000 });
  },
};
