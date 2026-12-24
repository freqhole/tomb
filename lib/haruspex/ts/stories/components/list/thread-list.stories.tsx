import { ThreadList, type ListSource, type ListStatus } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

interface Entry {
  id: string;
  text: string;
  mine: boolean;
}

const TOTAL = 2000;
const PAGE = 40;
const entry = (index: number, mine = index % 3 === 0): Entry => ({
  id: `e${index}`,
  text: index % 8 === 0 ? `entry ${index + 1}: a longer note that wraps over a couple of lines so rows have different heights` : `entry ${index + 1}`,
  mine,
});

// newest first, as ThreadList expects: older entries are appended at the end of the array.
function historySource() {
  const [items, setItems] = createSignal<Entry[]>(Array.from({ length: PAGE }, (_, offset) => entry(TOTAL - 1 - offset)));
  const [status, setStatus] = createSignal<ListStatus>("idle");
  let newest = TOTAL;
  let oldest = TOTAL - PAGE;
  const source: ListSource<Entry> = {
    items,
    status,
    hasMore: direction => direction === "end" && oldest > 0,
    loadMore: direction => new Promise<void>(resolve => {
      if (direction !== "end" || oldest <= 0) return resolve();
      setStatus("loading");
      setTimeout(() => {
        const count = Math.min(PAGE, oldest);
        setItems(list => [...list, ...Array.from({ length: count }, (_, offset) => entry(oldest - 1 - offset))]);
        oldest -= count;
        setStatus("idle");
        resolve();
      }, 500);
    }),
  };
  const arrive = (mine: boolean) => setItems(list => [entry(newest++, mine), ...list]);
  return { source, arrive };
}

const meta = {
  title: "Components/List/Thread list",
  component: ThreadList,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "a bottom-anchored list for conversations and logs: it opens at the newest entry, loads older ones as you scroll up without moving what you are reading, follows new entries while you are at the bottom and offers a jump button otherwise. the data in these stories is made up." } },
  },
  decorators: [Story => <div style={{ "--hx-thread-list-height": "min(22rem, 60dvh)", "max-inline-size": "32rem" }}><Story /></div>],
} satisfies Meta<typeof ThreadList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Endless: Story = {
  name: "endless log",
  parameters: { docs: { description: { story: "2,000 entries loaded 40 at a time half a second after you near the top. \"new entry\" counts on the jump button when you are scrolled up; \"my entry\" always scrolls into view." } } },
  render: () => {
    const { source, arrive } = historySource();
    return (
      <>
        <div style={{ display: "flex", gap: "var(--hx-space-2)", "margin-block-end": "var(--hx-space-2)", "font-family": "var(--hx-font)" }}>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => arrive(false)}>new entry</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => arrive(true)}>my entry</button>
        </div>
        <ThreadList
          source={source}
          key={(item: Entry) => item.id}
          label="log"
          listLabel="log entries"
          follows={(item: Entry) => item.mine}
        >
          {item => (
            <p style={{ margin: 0, padding: "var(--hx-space-2) var(--hx-space-3)", "text-align": item().mine ? "end" : "start" }}>{item().text}</p>
          )}
        </ThreadList>
      </>
    );
  },
} as Story;
