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
      manageFriend: async () => ({ ok: true }),
    } satisfies Pick<Peer, "snapshot" | "subscribe" | "groups" | "manageFriend"> as unknown as Peer;
  } finally {
    await base.close();
  }
}

type Args = { chat?: "off" | "tab"; groups?: "tab"; long?: boolean; width?: number };

function Example(props: Args & { peer: Peer }) {
  const [draft, setDraft] = createSignal("");
  const [direct, setDirect] = createSignal<readonly ChatMessage[]>(
    props.long ? long : [theirs("direct-first", people.sluggo, at(14, 11, 58), directText)],
  );
  const [unread, setUnread] = createSignal(4);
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
      ...(props.width ? { [people.rollo.id]: {
        thread: thread("rollo", long.slice(-500)), composer: { ...composer, onSend: undefined },
      } } : {}),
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
        unread: 2,
        thread: thread(club.id, [theirs("group-first", people.irma, at(14, 11, 57), groupText)]),
      },
      [neighbors.id]: { lastMessage: "anyone home?", lastActivityAt: at(14, 11, 48) },
    },
  };
  return props.width ? (
    <div data-workspace-demo style={{ width: `${props.width}px`, height: "640px" }}>
      <Workspace peer={props.peer} inlineChat={chat} appDirectory={{ apps: [
        { id: "freqhole", name: "freqhole", access: "member" },
        { id: "skein", name: "skein", access: "none" },
      ] }} />
    </div>
  ) : (
    <SocialPanel peer={props.peer} open chat={props.chat} groups={props.groups} inlineChat={chat} />
  );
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

function workspace(context: Parameters<NonNullable<Story["play"]>>[0]) {
  const canvas = within(context.canvasElement);
  const host = context.canvasElement.querySelector<HTMLElement>("[data-workspace-demo]")!;
  const frame = host.querySelector(".hx-workspace__frame")!;
  const pane = within(host.querySelector<HTMLElement>(".hx-workspace__pane")!);
  const t = storyTranslator(context.globals.locale);
  const trigger = () => host.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]')!;
  const composer = () => host.querySelector(".hx-chat-composer")!;
  const viewport = () => host.querySelector<HTMLElement>(".hx-thread-list__viewport")!;
  return { canvas, host, frame, pane, t, trigger, composer, viewport };
}

export const Workspace360: Story = {
  name: "workspace / 360px",
  args: { width: 360 },
  play: async context => {
    const { host, frame, trigger, composer } = workspace(context);
    await waitFor(() => expect(trigger()).toBeVisible());
    await expect(frame).toHaveAttribute("data-layout", "narrow");
    const avatar = trigger().querySelector(".hx-panel-toolbar__avatar")!.getBoundingClientRect();
    const bounds = host.getBoundingClientRect();
    await expect(bounds.width).toBe(360);
    await expect(avatar.width).toBe(80);
    await expect(avatar.x + avatar.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
    await expect(avatar.y + avatar.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
    await expect(trigger().querySelector(".hx-panel-toolbar__presence")).toBeVisible();
    await context.userEvent.click(trigger());
    const { row } = await peopleList(context);
    await context.userEvent.click(row("sluggo"));
    await waitFor(() => expect(composer()).toBeVisible());
    await expect(composer().getBoundingClientRect().bottom).toBeCloseTo(bounds.bottom, 0);
  },
};

export const Workspace720: Story = {
  name: "workspace / 720px",
  args: { width: 720 },
  play: async context => {
    const { canvas, host, frame, pane, t } = workspace(context);
    await waitFor(() => expect(frame).toHaveAttribute("data-layout", "wide"));
    await expect(host.getBoundingClientRect().width).toBe(720);
    await expect(frame.querySelector(".hx-social-panel-root")!.getBoundingClientRect().width).toBe(320);
    await expect(canvas.queryByRole("tablist")).not.toBeInTheDocument();
    const { row } = await peopleList(context);
    const listItem = row("sluggo").closest<HTMLElement>('[role="listitem"]')!;
    listItem.focus();
    await context.userEvent.keyboard("{ArrowDown}");
    await expect(document.activeElement).not.toBe(listItem);
    await context.userEvent.click(row("sluggo"));
    await expect(pane.findByText(directText)).resolves.toBeVisible();
    await expect(row("sluggo")).toHaveAttribute("aria-current", "true");
    await context.userEvent.keyboard("{Escape}");
    await expect(pane.queryByText(directText)).not.toBeInTheDocument();
    await context.userEvent.click(canvas.getByRole("button", { name: "record club" }));
    await expect(pane.findByText(groupText)).resolves.toBeVisible();
    await context.userEvent.click(pane.getByRole("button", { name: t("groups-detail") }));
    await expect(pane.findByRole("region", { name: t("groups-detail") })).resolves.toBeVisible();
    const search = canvas.getByRole("searchbox", { name: t("directory-search") });
    await context.userEvent.type(search, "freq");
    await expect(canvas.queryByRole("button", { name: t("apps-open", { app: "skein" }) })).not.toBeInTheDocument();
    await context.userEvent.clear(search);
    // apps are rows of the same list, so arrows move between its list items.
    const app = canvas.getByRole("button", { name: t("apps-open", { app: "freqhole" }) });
    const appItem = app.closest<HTMLElement>('[role="listitem"]')!;
    appItem.focus();
    await context.userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toContainElement(
      canvas.getByRole("button", { name: t("apps-open", { app: "skein" }) })));
    await context.userEvent.click(app);
    await expect(pane.findByRole("heading", { name: "freqhole" })).resolves.toBeVisible();
  },
};

export const Workspace1280: Story = {
  name: "workspace / 1280px / 1 and 500 messages",
  args: { width: 1280 },
  play: async context => {
    const { host, frame, composer, viewport } = workspace(context);
    await waitFor(() => expect(frame).toHaveAttribute("data-layout", "wide"));
    await expect(host.getBoundingClientRect().width).toBe(1280);
    const { row } = await peopleList(context);
    await context.userEvent.click(row("sluggo"));
    await waitFor(() => expect(composer()).toBeVisible());
    const y = composer().getBoundingClientRect().y;
    await context.userEvent.click(row("rollo"));
    await waitFor(() => expect(viewport().scrollHeight).toBeGreaterThan(viewport().clientHeight));
    await expect(composer().getBoundingClientRect().y).toBeCloseTo(y, 0);
    await expect(composer().getBoundingClientRect().bottom).toBeCloseTo(host.getBoundingClientRect().bottom, 0);
  },
};

export const WorkspaceResize: Story = {
  name: "workspace / selection survives resize",
  args: { width: 360 },
  play: async context => {
    const { canvas, host, frame, trigger, composer } = workspace(context);
    await waitFor(() => expect(trigger()).toBeVisible());
    await context.userEvent.click(trigger());
    const { row } = await peopleList(context);
    await context.userEvent.click(row("sluggo"));
    const input = await canvas.findByRole("textbox");
    await context.userEvent.type(input, "unfinished");
    const initial = composer();
    for (const [width, layout] of [[720, "wide"], [360, "narrow"], [1280, "wide"]] as const) {
      host.style.width = `${width}px`;
      await waitFor(() => expect(frame).toHaveAttribute("data-layout", layout));
      await expect(canvas.getByText(directText, { selector: ".hx-chat-messages__text" })).toBeVisible();
      await expect(input).toHaveValue("unfinished");
      await expect(composer()).toBe(initial);
      await expect(input).toHaveFocus();
    }
  },
};

export const Direct: Story = {
  play: async (context) => {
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
  },
};

export const Profile: Story = {
  play: async (context) => {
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
  },
};

export const Group: Story = {
  play: async (context) => {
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
  },
};

export const SeparateGroups: Story = {
  args: { groups: "tab" },
  play: async (context) => {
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
  },
};

export const Blocked: Story = {
  play: async (context) => {
    const { t, friends, row, offline } = await peopleList(context);
    await context.userEvent.click(offline());
    await context.userEvent.click(row("butch"));
    await expect(friends.getByText(t("chat-inline-blocked"))).toBeVisible();
    await expect(
      friends.queryByRole("textbox", { name: t("chat-message") }),
    ).not.toBeInTheDocument();
    const history = within(friends.getByRole("region", { name: t("chat-history") }));
    await expect(await history.findByText("see you around")).toBeVisible();
  },
};

export const Empty: Story = {
  play: async (context) => {
    const { t, friends, row } = await peopleList(context);
    await context.userEvent.click(row("rollo"));
    await expect(friends.getByText(t("chat-no-messages"))).toBeVisible();
    await context.userEvent.click(friends.getByRole("button", { name: t("chat-inline-back") }));
    await expect(row("rollo")).toHaveFocus();
  },
};

export const LongThread: Story = {
  args: { long: true },
  play: async (context) => {
    const { t, friends, row } = await peopleList(context);
    const first = () =>
      context.canvasElement.querySelector(".hx-people-row--friend [data-row-trigger]");
    await expect(first()).toBe(row("irma"));
    await context.userEvent.click(row("sluggo"));
    const history = friends.getByRole("region", { name: t("chat-history") });
    await expect(await within(history).findByText(long.at(-1)!.text)).toBeVisible();
    await expect(history.querySelectorAll(".hx-chat-thread__entry").length).toBeLessThan(100);
    await context.userEvent.type(
      friends.getByRole("textbox", { name: t("chat-message") }),
      "i found the tape{Enter}",
    );
    await context.userEvent.click(friends.getByRole("button", { name: t("chat-inline-back") }));
    await expect(first()).toBe(row("sluggo"));
  },
};

export const ChatOff: Story = {
  args: { chat: "off" },
  play: async (context) => {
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
  },
};

export const ChatTab: Story = {
  args: { chat: "tab" },
  play: async (context) => {
    const { t, panel, friends, row } = await peopleList(context);
    await expect(panel.getByRole("tab", { name: t("chat-conversations") })).toBeVisible();
    await expect(friends.queryByText(directText)).not.toBeInTheDocument();
    await context.userEvent.click(row("sluggo"));
    await expect(
      friends.getByRole("button", { name: t("friends-detail-add-alias") }),
    ).toBeVisible();
  },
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
  play: async context => {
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
  },
};
