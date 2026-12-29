import type { Peer, PeerSnapshot } from "@freqhole/haruspex/peer";
import {
  SocialPanel,
  UiI18nProvider,
  Workspace,
  type ChatMessage,
  type InlineChatData,
} from "@freqhole/haruspex/solid/ui";
import { buildWorld } from "@freqhole/haruspex/testing";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { withPreviewWidth } from "../../_support/preview-width";
import { storyTranslator } from "../../_support/pseudo";
import { at, byDay, longThread, own, theirs } from "../../components/chat/fixtures";

const now = at(14, 12, 0);
const club = {
  id: "record-club",
  name: "record club",
  owner: people.irma,
  role: "member" as const,
};
const neighbors = { ...club, id: "neighbors", name: "neighbors", owner: people.rollo };
const directText = "the record swap starts at six";
const groupText = "bring a tape for the swap";
const long = longThread();

async function fakePeer(): Promise<Peer> {
  const base = buildWorld(["nancy"]).peers.nancy;
  try {
    const snapshot: PeerSnapshot = {
      ...(await base.snapshot()),
      friends: {
        groups: [
          {
            id: "people",
            heading: "",
            friends: [
              { person: { ...people.sluggo, bio: "collects records" }, presence: "online" },
              { person: people.irma, presence: "nearby" },
              { person: people.rollo, presence: "online" },
              { person: people.butch, presence: "offline" },
            ],
          },
        ],
      },
      groups: { owned: [], memberOf: [neighbors, club], invites: [] },
    };
    return {
      snapshot: async () => snapshot,
      subscribe: () => () => {},
      groups: base.groups,
      capabilities: base.capabilities,
      manageFriend: async () => ({ ok: true }),
    } satisfies Pick<Peer, "snapshot" | "subscribe" | "groups" | "capabilities" | "manageFriend"> as unknown as Peer;
  } finally {
    await base.close();
  }
}

type Args = { chat?: "off" | "tab"; groups?: "tab"; long?: boolean; workspace?: boolean; groupCatchingUp?: boolean };

function Example(props: Args & { peer: Peer }) {
  const [draft, setDraft] = createSignal("");
  const [direct, setDirect] = createSignal<readonly ChatMessage[]>(
    props.long ? long : [theirs("direct-first", people.sluggo, at(14, 11, 58), directText)],
  );
  const [unread, setUnread] = createSignal(4);
  const [groupUnread, setGroupUnread] = createSignal(2);
  const [groupDraft, setGroupDraft] = createSignal("");
  const [groupMessages, setGroupMessages] = createSignal<readonly ChatMessage[]>(
    [theirs("group-first", people.irma, at(14, 11, 57), groupText)],
  );
  const thread = (id: string, messages: readonly ChatMessage[]) => ({
    conversationId: id,
    groups: byDay(messages),
    hasOlder: false,
    loadingOlder: false,
    onLoadOlder: () => {},
  });
  const composer = {
    state: "ready",
    sealStatus: "ready",
    get draft() { return draft(); },
    onDraftChange: setDraft,
    onSend: (text: string) => {
      setDirect(messages => [...messages, own("sent", now, text.trim())]);
      setDraft("");
    },
  } as const;
  const chat: InlineChatData = {
    direct: {
      [people.sluggo.id]: {
        get lastMessage() {
          return direct().at(-1)?.text;
        },
        get lastActivityAt() {
          return direct().at(-1)?.sentAt;
        },
        get unread() {
          return unread();
        },
        get thread() {
          return { ...thread("sluggo", direct()), onReadUpTo: () => setUnread(0) };
        },
        composer,
      },
      [people.irma.id]: { lastMessage: "i saved the cover", lastActivityAt: at(14, 11, 55) },
      ...(props.workspace ? { [people.rollo.id]: { thread: thread("rollo", [theirs("rollo-first", people.rollo, at(14, 11, 50), "got it")]), composer } } : {}),
      [people.butch.id]: {
        lastMessage: "see you around",
        lastActivityAt: at(14, 11, 59),
        blocked: true,
        thread: thread("butch", [
          theirs("blocked-first", people.butch, at(14, 11, 59), "see you around"),
        ]),
        composer: { state: "ready", sealStatus: "ready", draft: "" },
      },
    },
    group: {
      [club.id]: {
        lastMessage: groupText,
        lastActivityAt: at(14, 11, 57),
        get unread() { return groupUnread(); },
        get thread() {
          return {
            ...thread(club.id, groupMessages()),
            onReadUpTo: props.groupCatchingUp ? () => setGroupUnread(0) : undefined,
          };
        },
        composer: props.groupCatchingUp ? {
          state: "ready",
          sealStatus: "catching-up",
          get draft() { return groupDraft(); },
          onDraftChange: setGroupDraft,
          onSend: text => {
            setGroupMessages(messages => [...messages, own(`queued-${messages.length}`, now, text, { status: "pending" })]);
            setGroupDraft("");
          },
        } : undefined,
      },
      [neighbors.id]: { lastMessage: "anyone home?", lastActivityAt: at(14, 11, 48) },
    },
  };
  return props.workspace
    ? <div data-workspace-demo style={{ height: "640px" }}><Workspace peer={props.peer} inlineChat={chat} /></div>
    : <SocialPanel peer={props.peer} open chat={props.chat} groups={props.groups} inlineChat={chat} />;
}

const meta = {
  title: "Scenarios/Chat/Inline",
  parameters: { haruspex: {} },
  loaders: [async () => ({ peer: await fakePeer() })],
  render: (args, context) => (
    <UiI18nProvider
      translate={storyTranslator(context.globals.locale)}
      locale="en-US"
      now={() => now}
    >
      <Example {...args} peer={context.loaded.peer as Peer} />
    </UiI18nProvider>
  ),
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

async function peopleList(context: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(context.globals.locale);
  const canvas = within(context.canvasElement);
  const panel = within(
    await canvas.findByRole("region", { name: t("panel-region", { name: "nancy" }) }),
  );
  const label = new RegExp(`^${t("friends-list-title")}`);
  const friends = within(panel.queryByRole("tabpanel", { name: label }) ??
    panel.getByRole("list", { name: t("friends-list-title") }));
  const row = (name: string) =>
    friends
      .getAllByRole("button", { name: new RegExp(`^${name}`) })
      .find((button) => button.hasAttribute("data-row-trigger"))!;
  const offline = () =>
    friends
      .getAllByRole("button", { name: new RegExp(`^${t("friends-list-offline")}`) })
      .find((button) => button.hasAttribute("aria-expanded"))!;
  return { t, panel, friends, row, offline };
}

export const Direct: Story = {
  play: autoplay(async (context) => {
    const { t, panel, friends, row, offline } = await peopleList(context);
    await expect(panel.queryByText(t("chat-conversations"))).not.toBeInTheDocument();
    await expect(friends.queryByText("collects records")).not.toBeInTheDocument();
    const preview = friends.getByText(directText);
    const sluggoRow = row("sluggo");
    await expect(sluggoRow).toHaveAccessibleDescription(directText);
    await expect(preview.closest("[role=listitem]")?.querySelector("time")).toHaveTextContent(
      "2 minutes ago",
    );
    await expect(
      friends.getByText(t("chat-conversations-unread", { count: 4 })),
    ).toBeInTheDocument();
    await expect(panel.getByRole("tab", { name: /^friends/ })).toHaveTextContent("6");
    await expect(
      Array.from(
        context.canvasElement.querySelectorAll(".hx-people-row--friend [data-row-trigger]"),
      ),
    ).toEqual([sluggoRow, row("irma"), row("rollo")]);
    await context.userEvent.click(offline());
    await expect(
      Array.from(
        context.canvasElement.querySelectorAll(".hx-people-row--friend [data-row-trigger]"),
      ),
    ).toEqual([row("sluggo"), row("irma"), row("rollo"), row("butch")]);
    await context.userEvent.type(
      friends.getByRole("searchbox", { name: t("friends-list-search") }),
      directText,
    );
    await expect(friends.queryByText(directText)).not.toBeInTheDocument();
    await context.userEvent.click(friends.getByRole("button", { name: t("list-search-clear") }));
    await context.userEvent.click(row("sluggo"));
    const thread = within(friends.getByRole("region", { name: /sluggo/ }));
    const back = thread.getByRole("button", { name: t("chat-inline-back") });
    await expect(back).toHaveFocus();
    await expect(await thread.findByText(directText)).toBeVisible();
    await expect(thread.getByRole("region", { name: t("chat-history") })).toBeVisible();
    await context.userEvent.type(
      thread.getByRole("textbox", { name: t("chat-message") }),
      "see you there{Enter}",
    );
    await expect(await thread.findByText("see you there")).toBeVisible();
    await context.userEvent.click(back);
    await expect(row("sluggo")).toBeVisible();
    await expect(friends.getByText("see you there")).toBeVisible();
    await expect(
      friends.queryByText(t("chat-conversations-unread", { count: 4 })),
    ).not.toBeInTheDocument();
    // a friend with no messages yet.
    await context.userEvent.click(row("rollo"));
    await expect(friends.getByText(t("chat-no-messages"))).toBeVisible();
    await context.userEvent.click(friends.getByRole("button", { name: t("chat-inline-back") }));
    await expect(row("rollo")).toHaveFocus();
    // butch has blocked nancy: the history stays, the composer goes.
    await context.userEvent.click(row("butch"));
    await expect(friends.getByText(t("chat-inline-blocked"))).toBeVisible();
    await expect(
      friends.queryByRole("textbox", { name: t("chat-message") }),
    ).not.toBeInTheDocument();
    const history = within(friends.getByRole("region", { name: t("chat-history") }));
    await expect(await history.findByText("see you around")).toBeVisible();
  }),
};

export const Profile: Story = {
  play: autoplay(async (context) => {
    const { t, friends, row } = await peopleList(context);
    await context.userEvent.click(row("sluggo"));
    const thread = within(friends.getByRole("region", { name: /sluggo/ }));
    const [person, avatar, sender] = thread.getAllByRole("button", { name: "sluggo" });
    await expect(person.querySelector('[data-presence="online"]')).toBeInTheDocument();
    await expect(avatar.querySelector(".hx-avatar")).toBeInTheDocument();
    await expect(sender.querySelector(".hx-avatar")).not.toBeInTheDocument();
    const body = within(context.canvasElement.ownerDocument.body);
    for (const trigger of [avatar, sender]) {
      await context.userEvent.hover(trigger);
      await expect(await body.findByText("collects records")).toBeVisible();
      await context.userEvent.unhover(trigger);
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
    }
    await context.userEvent.pointer([{ target: person, keys: "[TouchA>]" }, { keys: "[/TouchA]" }]);
    await expect(person).toHaveAttribute("aria-expanded", "true");
    // the card itself opens the friend detail.
    await context.userEvent.click((await body.findByRole("region", { name: "sluggo" })).querySelector<HTMLElement>("[data-person-summary]")!);
    await expect(
      friends.getByRole("button", { name: t("friends-detail-add-alias") }),
    ).toBeVisible();
    await context.userEvent.click(friends.getByRole("button", { name: t("friends-menu-start-conversation") }));
    await expect(await within(friends.getByRole("region", { name: t("chat-history") })).findByText(directText)).toBeVisible();
    await context.userEvent.click(friends.getByRole("button", { name: t("chat-inline-back") }));
    await expect(friends.getByRole("button", { name: t("friends-detail-add-alias") })).toBeVisible();
  }),
};

export const Group: Story = {
  play: autoplay(async (context) => {
    const { t, friends, row } = await peopleList(context);
    await expect(
      Array.from(
        context.canvasElement.querySelectorAll(".hx-people-row--group [data-row-trigger]"),
      ),
    ).toEqual([row("record club"), row("neighbors")]);
    await expect(row("record club")).toHaveAccessibleDescription(groupText);
    await context.userEvent.click(row("record club"));
    const thread = within(friends.getByRole("region", { name: "record club" }));
    await expect(thread.getByRole("heading", { name: "record club" })).toBeVisible();
    await expect(await thread.findByText(groupText)).toBeVisible();
    await context.userEvent.click(thread.getByRole("button", { name: t("groups-detail") }));
    const detail = within(friends.getByRole("region", { name: t("groups-detail") }));
    await context.userEvent.click(detail.getByRole("button", { name: t("friends-menu-start-conversation") }));
    await expect(await within(friends.getByRole("region", { name: t("chat-history") })).findByText(groupText)).toBeVisible();
  }),
};

export const SeparateGroups: Story = {
  args: { groups: "tab" },
  play: autoplay(async (context) => {
    const { t, panel, friends } = await peopleList(context);
    await expect(friends.queryByText(groupText)).not.toBeInTheDocument();
    const label = t("friends-view-groups");
    await context.userEvent.click(panel.getByRole("tab", { name: label }));
    const groups = within(panel.getByRole("tabpanel", { name: label }));
    await expect(groups.getByRole("button", { name: "record club" })).toHaveAccessibleDescription(
      groupText,
    );
    await context.userEvent.click(groups.getByRole("button", { name: "record club" }));
    const history = within(groups.getByRole("region", { name: t("chat-history") }));
    await expect(await history.findByText(groupText)).toBeVisible();
  }),
};

export const GroupCatchingUp: Story = {
  args: { groupCatchingUp: true },
  parameters: { docs: { description: { story: "fake group history is still readable while this device catches up. reading clears the badge, but a new send stays queued." } } },
  play: autoplay(async context => {
    const { t, friends, row } = await peopleList(context);
    const badge = t("chat-conversations-unread", { count: 2 });
    await expect(friends.getByText(badge)).toBeVisible();
    await context.userEvent.click(row("record club"));
    const thread = within(friends.getByRole("region", { name: "record club" }));
    await expect(await thread.findByText(groupText)).toBeVisible();
    await expect(thread.getByRole("status")).toHaveTextContent(t("chat-seal-catching-up"));
    await context.userEvent.type(thread.getByRole("textbox", { name: t("chat-message") }), "i can bring a tape{Enter}");
    const queued = await thread.findByText("i can bring a tape");
    await expect(queued.closest("[data-message-id]")?.querySelector("[data-status]")).toHaveAttribute("data-status", "pending");
    await context.userEvent.click(thread.getByRole("button", { name: t("chat-inline-back") }));
    await expect(friends.queryByText(badge)).not.toBeInTheDocument();
  }),
};

export const LongThread: Story = {
  args: { long: true, workspace: true },
  play: autoplay(context => withPreviewWidth(360, async () => {
    // a narrow workspace: the avatar trigger sits in the middle, the composer stays flush to the bottom for a long and a short thread.
    const host = context.canvasElement.querySelector<HTMLElement>("[data-workspace-demo]")!;
    const trigger = await waitFor(() => host.querySelector<HTMLElement>('[data-tour="panel-trigger"]')!);
    await waitFor(() => expect(host.querySelector(".hx-workspace__frame")).toHaveAttribute("data-layout", "narrow"));
    const bounds = host.getBoundingClientRect();
    const avatar = trigger.querySelector(".hx-panel-toolbar__avatar")!.getBoundingClientRect();
    await expect(avatar.width).toBe(80);
    await expect(avatar.x + avatar.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
    await expect(avatar.y + avatar.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
    await context.userEvent.click(trigger);
    const { t, friends, row } = await peopleList(context);
    const first = () =>
      context.canvasElement.querySelector(".hx-people-row--friend [data-row-trigger]");
    const composer = () => host.querySelector(".hx-chat-composer")!.getBoundingClientRect();
    await expect(first()).toBe(row("irma"));
    await context.userEvent.click(row("sluggo"));
    const history = friends.getByRole("region", { name: t("chat-history") });
    await expect(await within(history).findByText(long.at(-1)!.text)).toBeVisible();
    await expect(history.querySelectorAll(".hx-chat-thread__entry").length).toBeLessThan(100);
    await expect(composer().bottom).toBeCloseTo(bounds.bottom, 0);
    const y = composer().y;
    await context.userEvent.type(
      friends.getByRole("textbox", { name: t("chat-message") }),
      "i found the tape{Enter}",
    );
    await context.userEvent.click(friends.getByRole("button", { name: t("chat-inline-back") }));
    await expect(first()).toBe(row("sluggo"));
    await context.userEvent.click(row("rollo"));
    await expect(await friends.findByText("got it")).toBeVisible();
    await expect(composer().y).toBeCloseTo(y, 0);
    await expect(composer().bottom).toBeCloseTo(bounds.bottom, 0);
  })),
};

export const ChatOff: Story = {
  args: { chat: "off" },
  play: autoplay(async (context) => {
    const { t, panel, friends, row } = await peopleList(context);
    await expect(
      panel.queryByRole("tab", { name: t("chat-conversations") }),
    ).not.toBeInTheDocument();
    await expect(friends.queryByText(directText)).not.toBeInTheDocument();
    await expect(friends.getByText("collects records")).toBeVisible();
    await context.userEvent.click(row("sluggo"));
    await expect(
      friends.getByRole("button", { name: t("friends-detail-add-alias") }),
    ).toBeVisible();
  }),
};

export const ChatTab: Story = {
  args: { chat: "tab" },
  play: autoplay(async (context) => {
    const { t, panel, friends, row } = await peopleList(context);
    await expect(panel.getByRole("tab", { name: t("chat-conversations") })).toBeVisible();
    await expect(friends.queryByText(directText)).not.toBeInTheDocument();
    await context.userEvent.click(row("sluggo"));
    await expect(
      friends.getByRole("button", { name: t("friends-detail-add-alias") }),
    ).toBeVisible();
  }),
};

export const EmptyChatPicker: Story = {
  render: (_args, context) => {
    const base = context.loaded.peer as Peer;
    const peer = {
      ...base,
      snapshot: async () => {
        const view = await base.snapshot();
        return { ...view, chat: { ...view.chat, threads: [], sealStatus: "unavailable" as const } };
      },
      chat: { subscribe: () => () => {} },
    } as unknown as Peer;
    return <UiI18nProvider translate={storyTranslator(context.globals.locale)}>
      <SocialPanel peer={peer} open chat="tab" route={{ tab: "conversations" }} />
    </UiI18nProvider>;
  },
  play: autoplay(async context => {
    const t = storyTranslator(context.globals.locale);
    const canvas = within(context.canvasElement);
    const start = await canvas.findByRole("button", { name: t("chat-conversations-start") });
    await context.userEvent.click(start);
    const search = canvas.getByRole("searchbox", { name: t("friends-list-search") });
    await expect(search).toHaveFocus();
    await context.userEvent.click(canvas.getByRole("button", { name: t("chat-conversations-back") }));
    await expect(canvas.getByRole("button", { name: t("chat-conversations-start") })).toHaveFocus();
    await context.userEvent.click(canvas.getByRole("button", { name: t("chat-conversations-start") }));
    await context.userEvent.type(canvas.getByRole("searchbox", { name: t("friends-list-search") }), "slug");
    const row = canvas.getAllByRole("button", { name: /^sluggo/ }).find(button => button.hasAttribute("data-row-trigger"))!;
    await context.userEvent.click(row);
    await expect(canvas.getByRole("region", { name: "sluggo" })).toBeVisible();
  }),
};
