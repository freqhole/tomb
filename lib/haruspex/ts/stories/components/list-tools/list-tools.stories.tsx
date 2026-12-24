import { CollapsibleSection, FilterChips, ListSearch } from "@freqhole/haruspex/solid/ui";
import { createSignal, For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const crates = ["dub plates", "field recordings", "jazz", "noise", "tape loops", "zines"];

function Tools() {
  const [query, setQuery] = createSignal("");
  const [kinds, setKinds] = createSignal<readonly string[]>([]);
  const [open, setOpen] = createSignal(true);
  const shown = () => crates.filter(crate => crate.includes(query().trim().toLowerCase()) && (kinds().length === 0 || kinds().some(kind => crate.startsWith(kind))));
  return (
    <div style={{ display: "grid", gap: "0.75rem", "max-inline-size": "24rem" }}>
      <ListSearch value={query()} onInput={setQuery} label="search crates" placeholder="search crates" />
      <FilterChips label="first letter" multiple selected={kinds()} onChange={setKinds}
        options={["d", "j", "t"].map(letter => ({ value: letter, label: letter, count: crates.filter(crate => crate.startsWith(letter)).length }))} />
      <CollapsibleSection heading="crates" count={shown().length} open={open()} onToggle={setOpen}>
        <ul aria-label="crates"><For each={shown()}>{crate => <li>{crate}</li>}</For></ul>
      </CollapsibleSection>
    </div>
  );
}

const meta = {
  title: "Components/List tools/Search, chips and sections",
  component: Tools,
  tags: ["autodocs"],
  parameters: {
    haruspex: { flow: "F4" },
    docs: { description: { component: "the small pieces every list shares: a search field with a clear button, filter chips (single or multi select) and a collapsible section whose state the parent keeps." } },
  },
} satisfies Meta<typeof Tools>;

export default meta;

export const Together: StoryObj<typeof meta> = {
  name: "together",
  parameters: { docs: { description: { story: "type to filter, clear with the button, press two chips, then collapse the section." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const search = canvas.getByRole("searchbox", { name: "search crates" });
    await userEvent.type(search, "tape");
    await expect(within(canvas.getByRole("list", { name: "crates" })).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: t("list-search-clear") }));
    await expect(search).toHaveValue("");
    await expect(search).toHaveFocus();
    const chips = within(canvas.getByRole("group", { name: "first letter" }));
    await userEvent.click(chips.getByRole("button", { name: /^d/ }));
    await userEvent.click(chips.getByRole("button", { name: /^j/ }));
    await expect(within(canvas.getByRole("list", { name: "crates" })).getAllByRole("listitem")).toHaveLength(2);
    const toggle = canvas.getByRole("button", { name: /^crates/ });
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(canvas.queryByRole("list", { name: "crates" })).toBeNull();
  },
};
