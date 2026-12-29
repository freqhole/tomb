import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { Workspace, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld, cast, settleScenario } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { byDay, longThread } from "../../components/chat/fixtures";
import { ConversationScenario, type ConversationArgs } from "./conversation-scenario";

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

export const Viewport: StoryObj<typeof meta> = {
  parameters: { haruspex: { edgeToEdge: true } },
  loaders: [async () => {
    const world = buildWorld(["nancy", "rollo"]);
    try {
      const sent = await world.peers.nancy.addFriend(cast.rollo.key);
      await settleScenario(world.env);
      const request = (await world.peers.rollo.snapshot()).requests.incoming[0];
      if (!sent.ok || !request || !(await world.peers.rollo.respondToRequest(request.id, "accept")).ok)
        throw new Error("could not prepare conversation");
      await settleScenario(world.env);
      return { world };
    } catch (error) {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
      throw error;
    }
  }],
  render: (_args, { loaded }) => {
    const world = loaded.world as ReturnType<typeof buildWorld>;
    onCleanup(() => {
      void Promise.all(Object.values(world.peers).map(peer => peer.close()))
        .catch(error => console.error("could not close conversation peers", error));
    });
    const t = useT();
    return <div style={{ height: "100dvh" }}>
      <Workspace peer={world.peers.nancy} inlineChat={{ direct: {
        [cast.rollo.key]: {
          thread: { conversationId: "rollo", groups: byDay(longThread(300)), hasOlder: false, loadingOlder: false, onLoadOlder: () => {} },
          composer: { draft: "", state: "ready", panel: <p role="alert">{t("chat-send-failed")}</p> },
        },
      } }} />
    </div>;
  },
  play: autoplay(async context => {
    const frame = window.frameElement;
    if (!frame || !(frame instanceof frame.ownerDocument.defaultView!.HTMLElement)) throw new Error("preview iframe missing");
    const original = frame.style.cssText;
    const resize = async (width: number, height: number) => {
      frame.style.setProperty("width", `${width}px`, "important");
      frame.style.setProperty("height", `${height}px`, "important");
      frame.style.setProperty("max-width", "none", "important");
      await waitFor(() => expect([window.innerWidth, window.innerHeight]).toEqual([width, height]));
    };
    try {
      await resize(1283, 768);
      const canvas = within(context.canvasElement);
      const row = (await canvas.findAllByRole("button", { name: /^rollo/ }))
        .find(button => button.hasAttribute("data-row-trigger"));
      if (!row) throw new Error("friend row missing");
      await context.userEvent.click(row);
      await canvas.findByRole("alert");
      for (const [width, height] of [[1283, 768], [1087, 768], [420, 800]]) {
        await resize(width, height);
        await waitFor(() => {
          expect(context.canvasElement.querySelector(".hx-workspace__frame")).toHaveAttribute("data-layout", width < 720 ? "narrow" : "wide");
          const pane = context.canvasElement.querySelector<HTMLElement>(".hx-chat-inline")!;
          const header = pane.querySelector<HTMLElement>("[data-screen-header]")!;
          const composer = pane.querySelector<HTMLElement>(".hx-chat-composer")!;
          const notice = composer.querySelector<HTMLElement>(".hx-chat-composer__panel")!;
          const field = composer.querySelector<HTMLElement>(".hx-chat-composer__row")!;
          const thread = pane.querySelector<HTMLElement>(".hx-thread-list__viewport")!;
          expect(header.getBoundingClientRect().top).toBeCloseTo(0, 0);
          expect(composer.getBoundingClientRect().bottom).toBeCloseTo(height, 0);
          expect(thread.getBoundingClientRect().bottom).toBeLessThanOrEqual(notice.getBoundingClientRect().top);
          expect(notice.getBoundingClientRect().bottom).toBeLessThanOrEqual(field.getBoundingClientRect().top);
          expect(pane.scrollHeight).toBeLessThanOrEqual(pane.clientHeight + 1);
          expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1);
          expect(thread.scrollHeight).toBeGreaterThan(thread.clientHeight);
        });
      }
    } finally {
      frame.style.cssText = original;
    }
  }),
};

export const TwoSides: StoryObj<typeof meta> = {
  name: "two sides of a conversation",
  play: autoplay(async ({ canvasElement, args, globals }) => {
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
  }),
};
