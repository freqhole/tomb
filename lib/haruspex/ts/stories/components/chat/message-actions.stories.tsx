import {
  ChatComposer,
  ChatThread,
  createChatCompose,
  type ChatDeleteScope,
  type ChatMessage,
} from "@freqhole/haruspex/solid/ui";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { statesStory } from "../../_support/states";
import { actionsThread, at, byDay, groupAllSeenThread, groupSeenThread, own, quickReactionOptions, reactionKeys, seenThread } from "./fixtures";

// the events spec caps reaction keys per sender.
const REACTION_KEYS_PER_SENDER = 16;

interface MessageActionsDemoProps {
  seed?: readonly ChatMessage[];
  // the fake facade: each one only logs, the story applies the change to its own copy of the thread.
  onReply?(message: ChatMessage): void;
  onCopy?(message: ChatMessage): void;
  onEdit?(message: ChatMessage, text: string): void;
  onDelete?(message: ChatMessage, scope: ChatDeleteScope): void;
  onSend?(text: string, replyTo?: string): void;
  onReact?(messageId: string, key: string): void;
  onUnreact?(messageId: string, key: string): void;
}

// a group thread and its composer wired to createChatCompose and fake chat events. delete for me only drops the
// story's local copy; delete for everyone leaves a tombstone, as the events spec renders it.
function MessageActionsDemo(props: MessageActionsDemoProps) {
  const [messages, setMessages] = createSignal<readonly ChatMessage[]>(props.seed ?? actionsThread);
  const [draft, setDraft] = createSignal("");
  let sent = 0;
  const update = (id: string, change: (message: ChatMessage) => ChatMessage) =>
    setMessages(list => list.map(message => (message.id === id ? change(message) : message)));
  const react = (add: boolean) => (id: string, key: string) => {
    (add ? props.onReact : props.onUnreact)?.(id, key);
    update(id, message => {
      const list = message.reactions ?? [];
      if (add && list.filter(reaction => reaction.mine).length >= REACTION_KEYS_PER_SENDER) return message;
      const all = list.some(reaction => reaction.key === key) ? list : [...list, { key, count: 0, mine: false, senders: [] }];
      const reactions = all
        .map(reaction => reaction.key !== key ? reaction : {
          ...reaction,
          mine: add,
          count: reaction.count + (add ? 1 : -1),
          senders: add ? [...(reaction.senders ?? []), "nancy"] : reaction.senders?.filter(name => name !== "nancy"),
        })
        .filter(reaction => reaction.count > 0);
      return { ...message, reactions };
    });
  };
  const compose = createChatCompose({
    draft,
    setDraft,
    onSend(text, replyTo) {
      props.onSend?.(text, replyTo);
      const quoted = messages().find(message => message.id === replyTo);
      const message = own(`n${++sent}`, at(16, 18, 10 + sent), text, { status: "sent" });
      setMessages(list => [...list, quoted ? { ...message, reply: { id: quoted.id, sender: quoted.direction === "theirs" ? quoted.sender : undefined, text: quoted.text } } : message]);
    },
    onEdit(message, text) {
      props.onEdit?.(message, text);
      update(message.id, current => ({ ...current, text, edited: { count: (current.edited?.count ?? 0) + 1 } }));
    },
  });
  return (
    <div style={{ display: "grid", gap: "var(--hx-space-2)", "max-inline-size": "48rem", "--hx-chat-thread-height": "min(26rem, 60dvh)" }}>
      <ChatThread
        conversationId="record-club-actions"
        groups={byDay(messages())}
        self={people.nancy}
        showReaderNames
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        showReactions
        quickReactions={quickReactionOptions}
        renderFullPicker={EmojiFullPicker}
        onReact={react(true)}
        onUnreact={react(false)}
        actions={{
          onReply: message => {
            props.onReply?.(message);
            compose.reply(message);
          },
          onCopy: message => props.onCopy?.(message),
          onEdit: message => compose.edit(message),
          onDelete: (message, scope) => {
            props.onDelete?.(message, scope);
            if (scope === "me") setMessages(list => list.filter(entry => entry.id !== message.id));
            else update(message.id, current => ({ ...current, text: "", deleted: true, reactions: undefined }));
          },
        }}
      />
      <ChatComposer draft={draft()} state="ready" sealStatus="ready" onDraftChange={setDraft}
        context={compose.context()} onCancelContext={compose.cancel} onSend={compose.submit} />
    </div>
  );
}

const about = (story: string) => ({ docs: { description: { story } } });
const NEEDS = ["peer.chat.send", "peer.chat.edit", "peer.chat.remove", "peer.chat.react", "peer.chat.markRead"];

const meta = {
  title: "Components/Chat/Message actions",
  component: MessageActionsDemo,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "reply, react, copy, edit and delete on a message. a mouse gets a bar on the row's top edge (react, reply, more); a right click, a long press or the context menu key opens the same menu at the press point. edit and delete for everyone are on your own messages only, edit stops after 10 edits. the composer carries the reply quote or the edit, escape cancels it. under your messages, \"read by\" and \"delivered to\" rows show who it reached. data and events are fake; needs: peer.sendMessage (chat.send with replyTo, chat.edit, chat.remove), needs: peer.reactions, needs: peer.readMarkers, needs: peer.chatDelivery." } },
    haruspex: { flow: "F6", needs: NEEDS },
  },
  args: {
    onReply: fn(),
    onCopy: fn(),
    onEdit: fn(),
    onDelete: fn(),
    onSend: fn(),
    onReact: fn(),
    onUnreact: fn(),
  },
} satisfies Meta<typeof MessageActionsDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

const row = (canvasElement: HTMLElement, id: string) => waitFor(() => {
  const found = canvasElement.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  if (!found) throw new Error(`message ${id} missing`);
  return found;
});
const body = (canvasElement: HTMLElement) => within(canvasElement.ownerDocument.body);
const menuItem = async (canvasElement: HTMLElement, name: string) => body(canvasElement).findByRole("menuitem", { name });

export const Overview: Story = {
  name: "message actions",
  parameters: about("the record club group. try everything: hover or tap a message for the bar, right click or long press for the menu, reply and jump back to the quote, edit your own messages, delete with one line of copy. irma's quote is loaded so it jumps; sluggo quotes a message that is not loaded and nancy quotes a deleted one. under nancy's newest message, the group shows who it was delivered to."),
  play: autoplay(async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    const oona = await row(canvasElement, "a4");
    const mine = await row(canvasElement, "a2");

    // who reacted: a chip's name is its emoji and count, its title lists who reacted.
    const chip = oona.querySelector<HTMLElement>(".hx-chat-reactions__chip")!;
    expect(chip).toHaveAttribute("title", "nancy, irma, fritzi");
    expect(chip).toHaveAccessibleDescription("nancy, irma, fritzi");

    // focusing a row shows react, reply and more; the more menu closes with escape and gives focus back to more.
    const newest = await row(canvasElement, "a6");
    newest.focus();
    const bar = within(newest).getByRole("toolbar", { name: t("chat-message-actions") });
    await waitFor(() => expect(getComputedStyle(bar).opacity).toBe("1"));
    const more = within(bar).getByRole("button", { name: t("chat-more-actions") });
    await userEvent.click(more);
    const menu = await body(canvasElement).findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent?.trim()))
      .toEqual([t("chat-add-reaction"), t("chat-reply"), t("chat-copy"), t("chat-edit"), t("chat-delete")]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body(canvasElement).queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(more));

    // react from the menu opens the shared overlay; escape gives focus back to the message.
    oona.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await menuItem(canvasElement, t("chat-add-reaction")));
    const quick = await body(canvasElement).findByRole("toolbar", { name: t("chat-pick-reaction") });
    await waitFor(() => expect(quick.contains(document.activeElement)).toBe(true));
    await userEvent.click(within(quick).getByRole("button", { name: t("chat-more-reactions") }));
    await waitFor(() => expect(document.activeElement).toHaveClass("hx-chat-reaction-overlay__full"));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvasElement.ownerDocument.querySelector(".hx-chat-reaction-overlay")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(oona));
    const oonaBar = within(oona).getByRole("toolbar", { name: t("chat-message-actions") });
    await userEvent.click(within(oonaBar).getByRole("button", { name: t("chat-add-reaction") }));
    const strip = await body(canvasElement).findByRole("toolbar", { name: t("chat-pick-reaction") });
    await userEvent.click(within(strip).getByRole("button", { name: "fire" }));
    expect(args.onReact).toHaveBeenCalledWith("a4", reactionKeys.fire);

    // reply puts the quote above the composer; the sent reply carries it and a click on the quote jumps back.
    oona.focus();
    await userEvent.click(within(oona).getByRole("button", { name: t("chat-reply") }));
    const field = within(canvasElement).getByRole<HTMLTextAreaElement>("textbox");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(canvasElement.querySelector(".hx-chat-composer__context .hx-chat-quote__text")?.textContent).toBe("can someone grab the folding table too");
    await userEvent.type(field, "i will{Enter}");
    expect(args.onSend).toHaveBeenCalledWith("i will", "a4");
    const reply = await row(canvasElement, "n1");
    await userEvent.click(within(reply).getByRole("button", { name: /can someone grab the folding table/ }));
    await waitFor(() => expect(canvasElement.querySelector('[data-message-id="a4"]')).toHaveAttribute("data-flash", "true"));

    // edit loads the message into the composer; enter saves and the message shows "edited".
    mine.focus();
    await userEvent.click(within(mine).getByRole("button", { name: t("chat-more-actions") }));
    await userEvent.click(await menuItem(canvasElement, t("chat-edit")));
    await waitFor(() => expect(field.value).toBe("i do, i'll bring it saturday"));
    await userEvent.clear(field);
    await userEvent.type(field, "i do, i'll bring it friday{Enter}");
    expect(args.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: "a2" }), "i do, i'll bring it friday");
    await waitFor(() => expect(mine.querySelector(".hx-chat-messages__edited")).not.toBeNull());

    // delete asks in one short line under the message, cancel focused first.
    mine.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await menuItem(canvasElement, t("chat-delete")));
    const ask = await within(mine).findByRole("group", { name: t("chat-delete-question") });
    expect(ask.querySelectorAll("p")).toHaveLength(1);
    const cancel = within(ask).getByRole("button", { name: t("chat-cancel") });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    await userEvent.click(cancel);
    expect(args.onDelete).not.toHaveBeenCalled();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await menuItem(canvasElement, t("chat-delete")));
    const ownConfirm = await within(mine).findByRole("group", { name: t("chat-delete-question") });
    await userEvent.click(within(ownConfirm).getByRole("button", { name: t("chat-delete-everyone") }));
    expect(args.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "a2" }), "everyone");
    await waitFor(() => expect(mine).toHaveAttribute("data-deleted", "true"));

    // a right click on someone else's message opens the menu at the pointer, with no edit; delete only removes it here.
    const box = oona.getBoundingClientRect();
    oona.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 40, clientY: box.top + 20 }));
    const theirs = await body(canvasElement).findByRole("menu");
    expect(within(theirs).queryByRole("menuitem", { name: t("chat-edit") })).toBeNull();
    await userEvent.click(await menuItem(canvasElement, t("chat-delete")));
    const confirm = await within(oona).findByRole("group", { name: t("chat-delete-question") });
    expect(within(confirm).queryByRole("button", { name: t("chat-delete-everyone") })).toBeNull();
    await userEvent.click(within(confirm).getByRole("button", { name: t("chat-delete-me") }));
    expect(args.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "a4" }), "me");
    await waitFor(() => expect(canvasElement.querySelector('[data-message-id="a4"]')).toBeNull());
  }),
};

const receipt = (target: HTMLElement, kind: "read" | "delivered") =>
  target.querySelector(`[data-receipt="${kind}"] > span:first-child`)?.textContent;
const stack = (target: HTMLElement) => target.querySelector<HTMLElement>(".hx-chat-messages__readers .hx-avatar-stack")!;
const stateRoot = (canvasElement: HTMLElement, name: string) => canvasElement.querySelector<HTMLElement>(`[data-state="${name}"]`)!;

const states = {
  "delivered and seen in a 1:1": {
    caption: "a chat with sluggo. \"read by sluggo\" sits under the newest message he has read. only the newest message shows its check (one check: sent, a relay holds it until his device picks it up), and the check fades after 5 seconds; a failed or pending message keeps its mark.",
    args: { seed: seenThread },
  },
  "delivered and seen in a group (preview)": {
    caption: "a preview: the events spec does not send reads in groups yet. under nancy's newest message, one row: fritzi and oona only got it (muted circles, first), irma and sluggo read it (full circles, after). the text names the readers; the tooltip on the row lists both, each circle says \"read by\" or \"delivered to\" its person, and \"+n\" lists the ones it hides the same way.",
    args: { seed: groupSeenThread },
  },
  "read by everyone in a group (preview)": {
    caption: "preview only: if every group member had read nancy's newest message, the row would say \"read by everyone\" and no circle would be muted.",
    args: { seed: groupAllSeenThread },
  },
} satisfies Record<string, { caption: string; args: Partial<MessageActionsDemoProps> }>;

export const States: Story = {
  ...statesStory(states, (args: MessageActionsDemoProps) => <MessageActionsDemo {...args} />),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const direct = stateRoot(canvasElement, "delivered and seen in a 1:1");
    expect(receipt(await row(direct, "s1"), "read")).toBe(t("chat-read-by", { name: people.sluggo.name }));
    expect((await row(direct, "s2")).querySelector("[data-status]")).toBeNull();
    expect((await row(direct, "s3")).querySelector('[data-status="sent"]')).not.toBeNull();

    const group = await row(stateRoot(canvasElement, "delivered and seen in a group (preview)"), "a6");
    expect(group.querySelectorAll(".hx-chat-messages__readers")).toHaveLength(1);
    expect(receipt(group, "read")).toBe(t("chat-read-by-two", { first: people.irma.name, second: people.sluggo.name }));
    expect(stack(group).title).toBe(`${t("chat-read-by", { name: `${people.irma.name}, ${people.sluggo.name}` })} · ${t("chat-delivered-to", { name: `${people.fritzi.name}, ${people.oona.name}` })}`);
    expect(stack(group).querySelectorAll('[data-muted="true"]')).toHaveLength(2);
    const circles = Array.from(stack(group).querySelectorAll<HTMLElement>(".hx-avatar-stack__member"), circle => circle.title);
    expect(circles[0]).toBe(t("chat-delivered-to", { name: people.fritzi.name }));
    expect(circles.at(-1)).toBe(t("chat-read-by", { name: people.sluggo.name }));

    const everyone = await row(stateRoot(canvasElement, "read by everyone in a group (preview)"), "a6");
    expect(receipt(everyone, "read")).toBe(t("chat-read-by-everyone"));
    expect(stack(everyone).querySelector('[data-muted="true"]')).toBeNull();
  }),
};
