import { FriendList, type FriendListViewModel, type FriendView, type PersonView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

// made-up people, generated so the same count always gives the same list.
const names = ["ada", "bea", "cal", "dot", "eli", "fay", "gus", "hal", "ida", "jo", "kit", "lou", "mae", "ned", "ole", "pia", "quin", "rae", "sol", "tess"];
const tones: PersonView["tone"][] = ["pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose"];
const tagPool = ["neighbors", "record club", "family", "swap meet"];
const bios = ["", "tapes, zines and long walks", "here for the record swaps and the gossip about pressings, which goes on and on", "", "mostly offline"];
const presences: FriendView["presence"][] = ["online", "offline", "offline", "nearby", "offline", "unknown", "online"];
const MINUTE = 60_000;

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
  args: { model: generated(7), onOpen: fn(), ariaLabel: "friends" },
  parameters: {
    docs: { description: { component: "each friend once: online and nearby first, then one collapsible offline section. search matches names and aliases, tag chips narrow the list, and group by tag sections everyone under their first tag. a row click opens the friend's detail; the people here are generated." } },
    haruspex: { flow: "F4", matrix: [6, 9] },
  },
  render: args => <div style={{ "max-inline-size": "28rem" }}><FriendList {...args} /></div>,
} satisfies Meta<typeof FriendList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Seven: Story = {
  name: "seven people",
  parameters: { docs: { description: { story: "a small list: the online dot on each avatar, the bio or last seen on the second line, and ada's two tags as chips. the offline section starts collapsed." } } },
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const list = within(await canvas.findByRole("list", { name: "friends" }));
    const offline = list.getByRole("button", { name: new RegExp(`^${t("friends-list-offline")}`) });
    await expect(offline).toHaveAttribute("aria-expanded", "false");
    await expect(list.queryByText("bea")).toBeNull();
    await userEvent.click(offline);
    await expect(await list.findByText("bea")).toBeVisible();
    await expect(list.getAllByText(t("people-presence-online")).length).toBeGreaterThan(0);
    await userEvent.click(list.getByText("ada"));
    await expect(args.onOpen).toHaveBeenCalledWith("generated-0");
  },
};

export const Sixty: Story = {
  name: "sixty people",
  args: { model: generated(60) },
  parameters: { docs: { description: { story: "search by name or alias; the clear button empties the field and every friend comes back." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const search = canvas.getByRole("searchbox", { name: t("friends-list-search") });
    const rows = () => canvasElement.querySelectorAll('[role="listitem"]').length;
    const before = rows();
    await userEvent.type(search, "upstairs");
    // the matching friend is offline, so the offline header shows above them, open while searching.
    await waitFor(() => expect(rows()).toBe(2));
    await expect(canvas.getByText("cal")).toBeVisible();
    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    await expect(await canvas.findByText(t("friends-list-no-match"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("list-search-clear") }));
    await waitFor(() => expect(rows()).toBe(before));
  },
};

export const FourHundred: Story = {
  name: "four hundred people",
  args: { model: generated(400) },
  parameters: { docs: { description: { story: "a long list renders only the rows in view. a tag chip narrows it, group by tag sections it once per friend, and arrow keys move between rows." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const chips = within(canvas.getByRole("group", { name: t("friends-list-tag-filter") }));
    const family = chips.getByRole("button", { name: /^family/ });
    await userEvent.click(family);
    await expect(family).toHaveAttribute("aria-pressed", "true");
    const list = await canvas.findByRole("list", { name: "friends" });
    await waitFor(() => expect(list.querySelectorAll(".hx-friend-row").length).toBeGreaterThan(0));
    await userEvent.click(family);
    await userEvent.click(canvas.getByRole("button", { name: t("friends-list-group-by-tag") }));
    const sections = () => Array.from(list.querySelectorAll(".hx-collapsible__heading"), heading => heading.textContent);
    await waitFor(() => expect(sections()[0]).toBe("family"));
    const first = list.querySelector<HTMLElement>("[data-index]")!;
    first.focus();
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(canvasElement.ownerDocument.activeElement?.getAttribute("data-index")).toBe("1"));
  },
};

export const Empty: Story = {
  name: "empty",
  args: { model: { groups: [] } },
  parameters: { docs: { description: { story: "the list explains where accepted requests will appear." } } },
};
