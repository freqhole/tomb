import { EmptyState, memorySource, VirtualList, type ListSource, type ListStatus } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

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

const about = (story: string) => ({ docs: { description: { story } } });

const meta = {
  title: "Components/List/Virtual list",
  component: VirtualList,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a scrolling list that renders only the rows on screen and loads more as the end nears. one row is in the tab order; arrow keys, page up and down, home and end move between rows. the data in these stories is made up." } },
  },
  decorators: [Story => <div style={{ "--hx-list-height": "min(20rem, 60dvh)", "max-inline-size": "32rem" }}><Story /></div>],
} satisfies Meta<typeof VirtualList>;

export default meta;
type Story = StoryObj<typeof meta>;

// the source is built once per render; an inline call in the prop would build a new one on every read.
const render = (create: () => ListSource<Tape>) => () => {
  const source = create();
  return (
    <VirtualList
      source={source}
      key={(tape: Tape) => tape.id}
      label="tapes"
      empty={<EmptyState title="no tapes yet" />}
    >
      {tape => <TapeRow tape={tape()} />}
    </VirtualList>
  );
};

export const Short: Story = {
  name: "short list",
  parameters: about("20 rows; everything renders in normal flow."),
  render: render(() => memorySource(tapes(20))),
} as Story;

export const Paged: Story = {
  name: "500 rows in pages",
  parameters: about("500 rows already in memory, revealed 50 at a time as you scroll down. the play step moves through the list with the keyboard only."),
  render: render(() => memorySource(tapes(500))),
  play: async ({ canvasElement }) => {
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
  },
} as Story;

export const Huge: Story = {
  name: "10,000 rows",
  parameters: about("10,000 rows shown at once; only the ones on screen are in the page."),
  render: render(() => memorySource(tapes(10_000), { chunk: 10_000 })),
} as Story;

export const Infinite: Story = {
  name: "infinite loading",
  parameters: about("pages of 30 arrive 600 ms after you near the end, up to 1,000 rows; the edge says when more is on its way."),
  render: render(() => delayedSource({ total: 1000, page: 30, delayMs: 600 })),
} as Story;

export const LoadError: Story = {
  name: "load error with retry",
  parameters: about("the second page fails. the edge offers a retry, which loads it."),
  render: render(() => delayedSource({ total: 200, page: 15, delayMs: 400, failFirst: true })),
} as Story;

export const Empty: Story = {
  name: "empty",
  parameters: about("the source has nothing and nothing more to load."),
  render: render(() => memorySource<Tape>([])),
} as Story;
