import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { Workspace, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld, cast, castWorld, settleScenario, type SeededWorld } from "@freqhole/haruspex/testing";
import { createManagedSeal, createMemorySealStore, type ManagedSeal } from "@freqhole/haruspex/seal";
import { sha256 } from "@noble/hashes/sha256.js";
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

async function loadClearConversation() {
  const names = ["nancy", "rollo"] as const;
  const seals = new Map<string, ManagedSeal>();
  let world: SeededWorld | undefined;
  const close = async () => {
    try {
      await Promise.all(Object.values(world?.peers ?? {}).map(peer => peer.close()));
    } finally {
      for (const seal of seals.values()) seal.free();
    }
  };
  try {
    for (const name of names) seals.set(name, await createManagedSeal({
      store: createMemorySealStore(), me: { seed: sha256(`haruspex-cast:${name}`), identity: cast[name].key },
    }));
    const active = world = await buildWorld(names, { peerOptions: name => ({ chat: { seal: seals.get(name)! } }) });
    const { nancy, rollo } = active.peers;
    const thread = await rollo.chat.open(cast.nancy.key);
    if (!thread.ok) throw new Error("could not open conversation");
    const incoming = async (text: string) => {
      active.clock.advance(10 * 60_000);
      if (!(await rollo.chat.send(thread.value, { text })).ok) throw new Error("could not send chat");
      await settleScenario(active.env);
    };
    const clear = fn(nancy.chat.clear).mockResolvedValueOnce({ ok: false, reason: "failed", detail: "" });
    return { peer: { ...nancy, chat: { ...nancy.chat, clear } }, close, clear, incoming };
  } catch (error) {
    await close();
    throw error;
  }
}

export const ClearConversation: StoryObj<typeof meta> = {
  name: "clear locally, then receive a new message",
  parameters: { haruspex: { edgeToEdge: true } },
  loaders: [loadClearConversation],
  render: (_args, { loaded }) => {
    const { peer, close } = loaded as Awaited<ReturnType<typeof loadClearConversation>>;
    onCleanup(() => { void close().catch(error => console.error("could not close conversation peers", error)); });
    return <div style={{ height: "100dvh" }}>
      <Workspace peer={peer} notificationFocused={false} />
    </div>;
  },
  play: autoplay(async ({ canvasElement, globals, loaded, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const { clear, incoming } = loaded as Awaited<ReturnType<typeof loadClearConversation>>;
    const previous = castWorld.chats.find(chat => chat.id === "chat-nancy-rollo")!.messages.at(-1)!.text;
    const row = () => Array.from(canvasElement.querySelectorAll(".hx-people-row--friend"))
      .find(element => element.querySelector("[data-row-title] strong")?.textContent === people.rollo.name);
    const badge = () => row()?.querySelector(".hx-chat-inline__badge") ?? null;
    await waitFor(() => expect(badge()).not.toBeNull());
    // the virtual sidebar can replace the row while the seeded peers finish connecting.
    row()?.querySelector<HTMLButtonElement>("[data-row-trigger]")?.click();
    const view = await waitFor(() => {
      const view = canvasElement.querySelector<HTMLElement>(".hx-chat-inline");
      if (!view) throw new Error("friend view missing");
      return view;
    }, { onTimeout: error => error });
    const chat = within(view);
    await chat.findByText(previous);
    const ask = async () => {
      await userEvent.click(chat.getByRole("button", { name: t("devices-row-actions", { name: people.rollo.name }) }));
      await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("menuitem", { name: t("chat-clear") }));
      return within(await chat.findByRole("region", { name: t("chat-clear-question") }));
    };
    const cancel = (await ask()).getByRole("button", { name: t("chat-cancel") });
    await waitFor(() => expect(cancel).toHaveFocus());
    await userEvent.click(cancel);
    expect(clear).not.toHaveBeenCalled();
    expect(chat.getByText(previous)).toBeVisible();
    expect(badge()).not.toBeNull();

    const prompt = await ask();
    await userEvent.click(prompt.getByRole("button", { name: t("chat-clear") }));
    await waitFor(() => expect(chat.getByRole("alert")).toHaveTextContent(t("chat-clear-failed")));
    expect(chat.getByText(previous)).toBeVisible();
    expect(badge()).not.toBeNull();

    await userEvent.click(prompt.getByRole("button", { name: t("chat-clear") }));
    await chat.findByText(t("chat-no-messages"));
    await waitFor(() => expect(badge()).toBeNull());
    expect(chat.queryByRole("alert")).toBeNull();
    expect(view).toBeVisible();

    await incoming("the shop is open again");
    expect(await chat.findByText("the shop is open again")).toBeVisible();
    expect(chat.queryByText(previous)).toBeNull();
  }),
};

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
