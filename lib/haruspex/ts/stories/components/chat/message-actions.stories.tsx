import {
  ChatComposer,
  ChatThread,
  createChatCompose,
  type ChatDeleteScope,
  type ChatMessage,
} from "@freqhole/haruspex/solid/ui";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { createSignal, For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { actionsThread, at, byDay, groupAllSeenThread, groupSeenThread, own, quickReactionOptions, reactionKeys, seenThread } from "./fixtures";

// the events spec caps reaction keys per sender.
const REACTION_KEYS_PER_SENDER = 16;

interface MessageActionsDemoProps {
  seed?: readonly ChatMessage[];
  // a fixed width, for the widths story.
  width?: string;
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
    <div style={{ display: "grid", gap: "var(--hx-space-2)", "inline-size": props.width, "max-inline-size": props.width ?? "48rem",
      "--hx-chat-thread-height": props.width ? "18rem" : "min(26rem, 60dvh)" }}>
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
};

export const HoverBar: Story = {
  name: "hover bar and more menu",
  parameters: about("focusing a row (or hovering, or tapping it) shows react, reply and more. the more menu is a menu with arrow keys; escape closes it and puts focus back on more."),
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a6");
    target.focus();
    const bar = within(target).getByRole("toolbar", { name: t("chat-message-actions") });
    await waitFor(() => expect(getComputedStyle(bar).opacity).toBe("1"));
    const more = within(bar).getByRole("button", { name: t("chat-more-actions") });
    await userEvent.click(more);
    const menu = await body(canvasElement).findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent?.trim()))
      .toEqual([t("chat-add-reaction"), t("chat-reply"), t("chat-copy"), t("chat-edit"), t("chat-delete")]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body(canvasElement).queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(more));
  },
};

export const TheirMessageMenu: Story = {
  name: "menu on someone else's message",
  parameters: about("a right click on oona's message opens the menu where the pointer is. there is no edit, and delete only removes it here."),
  play: async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a4");
    const box = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 40, clientY: box.top + 20 }));
    const menu = await body(canvasElement).findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: t("chat-edit") })).toBeNull();
    await userEvent.click(await menuItem(canvasElement, t("chat-delete")));
    const confirm = await within(target).findByRole("group", { name: t("chat-delete-question") });
    expect(within(confirm).queryByRole("button", { name: t("chat-delete-everyone") })).toBeNull();
    await userEvent.click(within(confirm).getByRole("button", { name: t("chat-delete-me") }));
    expect(args.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "a4" }), "me");
    await waitFor(() => expect(canvasElement.querySelector('[data-message-id="a4"]')).toBeNull());
  },
};

export const DeleteConfirm: Story = {
  name: "delete confirmation",
  parameters: about("one short line under the message, cancel focused first. for everyone leaves \"message deleted\" in place for the whole chat."),
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a2");
    target.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await menuItem(canvasElement, t("chat-delete")));
    const confirm = await within(target).findByRole("group", { name: t("chat-delete-question") });
    expect(confirm.querySelectorAll("p")).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: t("chat-cancel") })));
  },
};

export const Reply: Story = {
  name: "reply and jump to the quote",
  parameters: about("reply puts the quote above the composer; escape or the close button cancels. the sent reply carries the quote, and clicking a loaded quote scrolls to that message and highlights it."),
  play: async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a4");
    target.focus();
    await userEvent.click(within(target).getByRole("button", { name: t("chat-reply") }));
    const field = within(canvasElement).getByRole("textbox");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(canvasElement.querySelector(".hx-chat-composer__context .hx-chat-quote__text")?.textContent).toBe("can someone grab the folding table too");
    await userEvent.type(field, "i will{Enter}");
    expect(args.onSend).toHaveBeenCalledWith("i will", "a4");
    const reply = await row(canvasElement, "n1");
    await userEvent.click(within(reply).getByRole("button", { name: /can someone grab the folding table/ }));
    await waitFor(() => expect(canvasElement.querySelector('[data-message-id="a4"]')).toHaveAttribute("data-flash", "true"));
  },
};

export const Edit: Story = {
  name: "edit in the composer",
  parameters: about("edit loads the message into the composer and the send button says save. enter saves, escape gives back what you were typing before. the message then shows \"edited\"; the count is in its title."),
  play: async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a2");
    target.focus();
    await userEvent.click(within(target).getByRole("button", { name: t("chat-more-actions") }));
    await userEvent.click(await menuItem(canvasElement, t("chat-edit")));
    const field = within(canvasElement).getByRole<HTMLTextAreaElement>("textbox");
    await waitFor(() => expect(field.value).toBe("i do, i'll bring it saturday"));
    await userEvent.clear(field);
    await userEvent.type(field, "i do, i'll bring it friday{Enter}");
    expect(args.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: "a2" }), "i do, i'll bring it friday");
    await waitFor(() => expect(target.querySelector(".hx-chat-messages__edited")).not.toBeNull());
  },
};

export const ReactFromMenu: Story = {
  name: "react from the menu",
  parameters: about("react in the menu (or the bar, or the add chip) opens the same reaction overlay as everywhere else: the quick reactions over the message, then \"more reactions\" for the full emoji picker. escape closes it and focus goes back to the message."),
  play: async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a4");
    target.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await userEvent.click(await menuItem(canvasElement, t("chat-add-reaction")));
    const quick = await body(canvasElement).findByRole("toolbar", { name: t("chat-pick-reaction") });
    await waitFor(() => expect(quick.contains(document.activeElement)).toBe(true));
    await userEvent.click(within(quick).getByRole("button", { name: t("chat-more-reactions") }));
    await waitFor(() => expect(document.activeElement).toHaveClass("hx-chat-reaction-overlay__full"));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvasElement.ownerDocument.querySelector(".hx-chat-reaction-overlay")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(target));
    const bar = within(target).getByRole("toolbar", { name: t("chat-message-actions") });
    await userEvent.click(within(bar).getByRole("button", { name: t("chat-add-reaction") }));
    const strip = await body(canvasElement).findByRole("toolbar", { name: t("chat-pick-reaction") });
    await userEvent.click(within(strip).getByRole("button", { name: "fire" }));
    expect(args.onReact).toHaveBeenCalledWith("a4", reactionKeys.fire);
  },
};

export const WhoReacted: Story = {
  name: "who reacted",
  parameters: about("the reactions component's own flow: a chip's name is its emoji and count, its title lists who reacted (the tooltip on hover, the description for a screen reader)."),
  play: async ({ canvasElement }) => {
    const target = await row(canvasElement, "a4");
    const chip = target.querySelector<HTMLElement>(".hx-chat-reactions__chip")!;
    expect(chip).toHaveAttribute("title", "nancy, irma, fritzi");
    expect(chip).toHaveAccessibleDescription("nancy, irma, fritzi");
  },
};

const WIDTHS = ["360px", "720px", "1280px"];

const receipt = (target: HTMLElement, kind: "read" | "delivered") =>
  target.querySelector(`[data-receipt="${kind}"] > span:first-child`)?.textContent;

export const DeliveredAndSeen: Story = {
  name: "delivered and seen in a 1:1",
  args: { seed: seenThread },
  parameters: about("a chat with sluggo. \"read by sluggo\" sits under the newest message he has read. only the newest message shows its check (one check: sent, a relay holds it until his device picks it up), and the check fades after 5 seconds; a failed or pending message keeps its mark. needs: peer.readMarkers (read), needs: peer.chatDelivery (delivery per recipient)."),
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    expect(receipt(await row(canvasElement, "s1"), "read")).toBe(t("chat-read-by", { name: people.sluggo.name }));
    expect((await row(canvasElement, "s2")).querySelector("[data-status]")).toBeNull();
    expect((await row(canvasElement, "s3")).querySelector('[data-status="sent"]')).not.toBeNull();
  },
};

const stack = (target: HTMLElement) => target.querySelector<HTMLElement>(".hx-chat-messages__readers .hx-avatar-stack")!;

export const GroupSeen: Story = {
  name: "delivered and seen in a group (preview)",
  args: { seed: groupSeenThread },
  parameters: about("a preview: the events spec does not send reads in groups yet. under nancy's newest message, one row: fritzi and oona only got it (muted circles, first), irma and sluggo read it (full circles, after). the text names the readers; the tooltip on the row lists both, each circle says \"read by\" or \"delivered to\" its person, and \"+n\" lists the ones it hides the same way."),
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a6");
    expect(target.querySelectorAll(".hx-chat-messages__readers")).toHaveLength(1);
    expect(receipt(target, "read")).toBe(t("chat-read-by-two", { first: people.irma.name, second: people.sluggo.name }));
    expect(stack(target).title).toBe(`${t("chat-read-by", { name: `${people.irma.name}, ${people.sluggo.name}` })} · ${t("chat-delivered-to", { name: `${people.fritzi.name}, ${people.oona.name}` })}`);
    expect(stack(target).querySelectorAll('[data-muted="true"]')).toHaveLength(2);
    const circles = Array.from(stack(target).querySelectorAll<HTMLElement>(".hx-avatar-stack__member"), circle => circle.title);
    expect(circles[0]).toBe(t("chat-delivered-to", { name: people.fritzi.name }));
    expect(circles.at(-1)).toBe(t("chat-read-by", { name: people.sluggo.name }));
  },
};

export const GroupAllSeen: Story = {
  name: "read by everyone in a group (preview)",
  args: { seed: groupAllSeenThread },
  parameters: about("everyone in the group read nancy's newest message, so the row says \"read by everyone\" and no circle is muted."),
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const target = await row(canvasElement, "a6");
    expect(receipt(target, "read")).toBe(t("chat-read-by-everyone"));
    expect(stack(target).querySelector('[data-muted="true"]')).toBeNull();
  },
};

export const Widths: Story = {
  name: "at 360, 720 and 1280 px",
  parameters: about("the same thread in a narrow panel, a medium pane and a wide workspace. the bar, the menu and the quote use the same components at every width."),
  render: args => (
    <div style={{ display: "grid", gap: "var(--hx-space-4)", "--hx-chat-thread-height": "18rem" }}>
      <For each={WIDTHS}>{width => <MessageActionsDemo {...args} width={width} />}</For>
    </div>
  ),
};
