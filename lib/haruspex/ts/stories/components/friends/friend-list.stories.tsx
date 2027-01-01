import { FriendList, FriendsMixed, type FriendListProps, type FriendListViewModel, type FriendView, type OutgoingFriendRequestView, type PersonView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

// made-up people, generated so the same count always gives the same list.
const names = ["ada", "bea", "cal", "dot", "eli", "fay", "gus", "hal", "ida", "jo", "kit", "lou", "mae", "ned", "ole", "pia", "quin", "rae", "sol", "tess"];
const tones: PersonView["tone"][] = ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"];
const tagPool = ["neighbors", "record club", "family", "swap meet"];
const bios = ["", "tapes, zines and long walks", "here for the record swaps and the gossip about pressings, which goes on and on", "", "mostly offline"];
const presences: FriendView["presence"][] = ["online", "offline", "offline", "nearby", "offline", "unknown", "online"];
const MINUTE = 60_000;
const group = { id: "tape-exchange", name: "tape exchange", description: "weekly tape swaps", role: "admin" as const };

function generated(count: number): FriendListViewModel {
  const friends = Array.from({ length: count }, (_, index): FriendView => {
    const name = index < names.length ? names[index]! : `${names[index % names.length]} ${Math.floor(index / names.length) + 1}`;
    const tags = index === 0 ? ["neighbors", "record club"] : index % 3 === 0 ? [tagPool[index % tagPool.length]!] : [];
    return {
      person: {
        id: `generated-${index}`,
        name,
        initials: name[0]!.toUpperCase(),
        tone: tones[index % tones.length]!,
        description: "",
        bio: bios[index % bios.length],
        ext: index % 4 === 0 ? { chat: 1 } : undefined,
      },
      presence: presences[index % presences.length]!,
      alias: index === 2 ? "cal from upstairs" : undefined,
      lastSeenAt: Date.now() - (index + 1) * 37 * MINUTE,
      tags,
    };
  });
  return { groups: [{ id: "all", heading: "friends", friends }] };
}

const meta = {
  title: "Components/Friends/Friend list",
  component: FriendList,
  tags: ["autodocs"],
  args: { count: 7, onOpen: fn(), ariaLabel: "friends" },
  argTypes: { count: { control: "select", options: [0, 7, 60, 10_000] } },
  parameters: {
    docs: { description: { component: "online and nearby friends appear once under their first matching tag, or in the untagged section. offline friends have a separate accordion. holding a filter pill keeps only that pill on. search matches names and aliases; a row opens the friend's detail. an empty list explains where accepted requests will appear." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
  render: args => <div style={{ "max-inline-size": "28rem" }}><FriendsMixed {...args} model={generated(args.count)}
    groupList={args.count ? [{ group, owned: true }] : undefined}
    statusOf={friend => friend.person.id === "generated-0" ? "listening to a new record" : undefined} /></div>,
} satisfies Meta<Omit<FriendListProps, "model"> & { count: number }>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "pick how many people with the `count` control. presence shows on each avatar, the offline accordion starts collapsed, one friend has two tags, and search matches names and aliases." } } },
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    let list = within(await canvas.findByRole("list", { name: "friends" }));
    const offline = list.getByRole("button", { name: new RegExp(`^${t("friends-list-offline")}`) });
    await expect(offline).toHaveAttribute("aria-expanded", "false");
    await expect(list.queryByText("bea")).toBeNull();
    await userEvent.click(offline);
    await expect(await list.findByText("bea")).toBeVisible();
    await userEvent.click(list.getByRole("button", { name: /^ada online$/ }));
    await expect(args.onOpen).toHaveBeenCalledWith("generated-0");
    await expect(list.getByText("listening to a new record")).toBeVisible();

    // search by name or alias; the clear button empties the field and every friend comes back.
    const search = canvas.getByRole("searchbox", { name: t("friends-list-search") });
    const rows = () => canvasElement.querySelectorAll('[role="listitem"]').length;
    await userEvent.type(search, "upstairs");
    // the matching friend is offline, so the offline header shows above them, open while searching.
    await waitFor(() => expect(rows()).toBe(2));
    await expect(canvas.getByText("cal")).toBeVisible();
    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    await expect(await canvas.findByText(t("friends-list-no-match"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("list-search-clear") }));
    await waitFor(() => expect(rows()).toBeGreaterThan(2));
    list = within(await canvas.findByRole("list", { name: "friends" }));

    const filters = within(canvas.getByRole("group", { name: t("friends-list-filters") }));
    await expect(filters.queryByRole("button", { name: t("friends-list-offline") })).not.toBeInTheDocument();
    await userEvent.click(filters.getByRole("button", { name: "record club" }));
    await expect(list.getByRole("button", { name: /^record club/ })).toBeVisible();
    await expect(list.getAllByText("ada")).toHaveLength(1);
    await userEvent.click(filters.getByRole("button", { name: "neighbors" }));
    await expect(list.getByRole("button", { name: /^neighbors/ })).toBeVisible();
    await expect(list.getAllByText("ada")).toHaveLength(1);
    // holding a pill, or opening its context menu, keeps only that pill on.
    const pill = (name: string) => filters.getByRole("button", { name });
    await expect(pill(t("groups-list"))).toHaveAttribute("aria-pressed", "true");
    await userEvent.pointer({ keys: "[MouseLeft>]", target: pill("record club") });
    await new Promise(resolve => setTimeout(resolve, 600));
    await userEvent.pointer({ keys: "[/MouseLeft]", target: pill("record club") });
    for (const [name, pressed] of [["record club", "true"], ["neighbors", "false"], [t("groups-list"), "false"]]) {
      await expect(pill(name)).toHaveAttribute("aria-pressed", pressed);
    }
    await userEvent.pointer({ keys: "[MouseRight]", target: pill("neighbors") });
    await expect(pill("neighbors")).toHaveAttribute("aria-pressed", "true");
    await expect(pill("record club")).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(pill(t("groups-list")));
    await expect(pill(t("groups-list"))).toHaveAttribute("aria-pressed", "true");
  }),
};

export const TenThousand: Story = {
  name: "ten thousand people",
  args: { count: 10_000 },
  parameters: { docs: { description: { story: "a long list renders only the rows in view; tag pills narrow it, and arrow keys move between rows." } } },
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const chips = within(canvas.getByRole("group", { name: t("friends-list-filters") }));
    const list = await canvas.findByRole("list", { name: "friends" });
    await waitFor(() => expect(list).toHaveAttribute("data-windowed", "true"));
    await expect(list.querySelectorAll("[data-index]").length).toBeLessThan(60);
    const family = chips.getByRole("button", { name: /^family/ });
    await userEvent.click(family);
    await expect(family).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(within(list).getByRole("button", { name: /^family/ })).toBeVisible());
    const first = list.querySelector<HTMLElement>("[data-index]")!;
    first.focus();
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(canvasElement.ownerDocument.activeElement?.getAttribute("data-index")).toBe("1"));
  }),
};

const pendingPerson = (name: string, tone: PersonView["tone"]): PersonView =>
  ({ id: `pending-${name}`, name, initials: name[0]!.toUpperCase(), tone, description: "" });
const pending: OutgoingFriendRequestView[] = [
  { id: "request-queued", direction: "outgoing", status: "pending", delivery: "queued", outboxId: "outbox-queued", person: pendingPerson("vic", "teal") },
  { id: "request-sent", direction: "outgoing", status: "pending", delivery: "sent", person: pendingPerson("wren", "rose") },
  { id: "request-held", direction: "outgoing", status: "pending", delivery: "held", person: pendingPerson("xan", "blue") },
  { id: "request-waiting", direction: "outgoing", status: "pending", delivery: "waiting", person: pendingPerson("yuki", "green") },
];

const openPending = fn();
const openWaiting = fn();
const waiting: PersonView[] = [pendingPerson("zed", "violet"), pendingPerson("uma", "orange")]
  .map(person => ({ ...person, id: person.id.replace("pending-", "waiting-") }));

export const WaitingToConfirm: Story = {
  name: "waiting to confirm after a restore",
  args: { count: 4, onOpen: openWaiting },
  parameters: { docs: { description: { story: "after a restore onto a new device, friends from the backup show in their own section until they confirm the new device. they are muted like pending requests and are not friends yet: no presence, no sharing. opening one shows the conversation, where messages wait until they confirm. a friend who says no, or whom you remove or block, leaves this section." } } },
  render: args => <div style={{ "max-inline-size": "28rem" }}><FriendsMixed {...args} model={generated(args.count)} waiting={waiting} /></div>,
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const list = within(await within(canvasElement).findByRole("list", { name: "friends" }));
    await expect(list.getByRole("button", { name: new RegExp(`^${t("friends-list-waiting")}`) })).toBeVisible();
    await expect(list.getAllByText(t("friends-waiting-confirm"))).toHaveLength(2);
    await userEvent.click(list.getAllByRole("button", { name: /^zed/ })[0]!);
    await expect(openWaiting).toHaveBeenCalledWith("waiting-zed");
  }),
};
export const PendingRequests: Story = {
  name: "pending requests",
  args: { count: 3 },
  parameters: { docs: { description: { story: "requests you sent show in their own section from the moment they are sent, each with how far it got: not sent yet, request sent, held by a relay or waiting for an answer. a decline is never shown; it stays waiting. once accepted the person moves to the friends above." } } },
  render: args => <div style={{ "max-inline-size": "28rem" }}><FriendsMixed {...args} model={generated(args.count)} pending={pending} onOpenPending={openPending} /></div>,
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const list = within(await within(canvasElement).findByRole("list", { name: "friends" }));
    await expect(list.getByRole("button", { name: new RegExp(`^${t("friends-list-pending")}`) })).toBeVisible();
    for (const state of ["queued", "sent", "held", "waiting"] as const) {
      await expect(list.getByText(t(`friends-pending-${state}`))).toBeVisible();
    }
    await userEvent.click(list.getAllByRole("button", { name: /^vic/ })[0]!);
    await expect(openPending).toHaveBeenCalledWith("request-queued");
  }),
};
