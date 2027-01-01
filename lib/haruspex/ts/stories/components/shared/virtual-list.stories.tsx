import { EmptyState, memorySource, VirtualList, type ListSource, type ListStatus } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { statesStory } from "../../_support/states";

interface Tape {
  id: string;
  title: string;
  detail: string;
}

const TITLES = ["blue tape", "loose reels", "side b hiss", "saturday swap", "basement session", "radio dub", "the long one"];
const tapes = (count: number, from = 0): Tape[] => Array.from({ length: count }, (_, offset) => {
  const index = from + offset;
  return {
    id: `t${index}`,
    title: `${TITLES[index % TITLES.length]} ${index + 1}`,
    detail: index % 6 === 0 ? "two sides, handwritten label, a little warped at the start of side a but it plays all the way through" : `${(index % 4) + 1} sides`,
  };
});

// a source that hands out pages after a delay, the way a store-backed source over a cursor query would.
function delayedSource(options: { total: number; page: number; delayMs: number; failFirst?: boolean }): ListSource<Tape> {
  const [items, setItems] = createSignal<Tape[]>(tapes(options.page));
  const [status, setStatus] = createSignal<ListStatus>("idle");
  let fail = options.failFirst ?? false;
  return {
    items,
    hasMore: direction => direction === "end" && items().length < options.total,
    status,
    total: () => options.total,
    loadMore: direction => new Promise<void>((resolve, reject) => {
      if (direction !== "end" || items().length >= options.total) return resolve();
      setStatus("loading");
      setTimeout(() => {
        if (fail) {
          fail = false;
          setStatus("idle");
          return reject(new Error("offline"));
        }
        setItems(list => [...list, ...tapes(Math.min(options.page, options.total - list.length), list.length)]);
        setStatus("idle");
        resolve();
      }, options.delayMs);
    }),
  };
}

const TapeRow = (props: { tape: Tape }) => (
  <div style={{ padding: "var(--hx-space-2) var(--hx-space-3)", "border-block-end": "1px solid var(--hx-border)" }}>
    <strong>{props.tape.title}</strong>
    <div>{props.tape.detail}</div>
  </div>
);

type SourceOptions = Parameters<typeof delayedSource>[0];

// the source is built once per list; an inline call in the prop would build a new one on every read.
const Tapes = (props: { create: () => ListSource<Tape> }) => (
  <VirtualList source={props.create()} key={(tape: Tape) => tape.id} label="tapes" empty={<EmptyState title="no tapes yet" />}>
    {tape => <TapeRow tape={tape()} />}
  </VirtualList>
);

const meta = {
  title: "Components/Shared/Virtual list",
  component: VirtualList,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a scrolling list that renders only the rows on screen and loads more as the end nears. one row is in the tab order; arrow keys, page up and down, home and end move between rows. the data in these stories is made up." } },
  },
  decorators: [Story => <div style={{ "--hx-list-height": "min(20rem, 60dvh)", "max-inline-size": "32rem" }}><Story /></div>],
} satisfies Meta<typeof VirtualList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { count: 500 },
  argTypes: { count: { control: "select", options: [0, 20, 500, 10_000] } },
  parameters: { docs: { description: { story: "pick how many rows with the `count` control; they are already in memory and revealed 50 at a time as you scroll down. 0 shows the empty state. the play step moves through 500 rows with the keyboard only." } } },
  render: (args: { count: number }) => (
    <Show when={{ count: args.count }} keyed>{({ count }) => <Tapes create={() => memorySource(tapes(count))} />}</Show>
  ),
  play: autoplay(async ({ canvasElement }) => {
    const list = await within(canvasElement).findByRole("list", { name: "tapes" });
    const rows = () => Array.from(list.querySelectorAll<HTMLElement>("[data-index]"));
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    rows()[0].focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await waitFor(() => expect(canvasElement.ownerDocument.activeElement?.getAttribute("data-index")).toBe("2"));
    await userEvent.keyboard("{End}");
    await waitFor(() => expect(Number(canvasElement.ownerDocument.activeElement?.getAttribute("data-index"))).toBeGreaterThanOrEqual(49));
    await userEvent.keyboard("{Home}");
    await waitFor(() => expect(canvasElement.ownerDocument.activeElement?.getAttribute("data-index")).toBe("0"));
  }),
} as Story;

const states = {
  "infinite loading": {
    caption: "pages of 30 arrive 600 ms after you near the end, up to 1,000 rows; the edge says when more is on its way.",
    args: { total: 1000, page: 30, delayMs: 600 },
  },
  "load error with retry": {
    caption: "the second page fails. the edge offers a retry, which loads it.",
    args: { total: 200, page: 15, delayMs: 400, failFirst: true },
  },
} satisfies Record<string, { caption: string; args: SourceOptions }>;

export const States = statesStory(states, (args: SourceOptions) => <Tapes create={() => delayedSource(args)} />) as Story;
