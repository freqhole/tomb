import {
  AccordionSection, AvatarWithStatus, Button, ContextMenu, HoverCard, Icon, Menu, PersonRef, PersonRefCard,
  Pill, PillBar, Row, Screen, SearchField, Sheet, Stack, TabBar, Text, TextField, useT,
} from "@freqhole/haruspex/solid/ui";
import { createSignal, For } from "solid-js";
import type { StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { autoplay } from "../_support/autoplay";

export default { title: "Components/patternz", id: "patterns" };

const people = ["mara", "niko", "sam", "sasha", "jo", "cass", "luz", "noor", "ren"];
const narrow = { "inline-size": "min(100%, calc(7 * var(--hx-control-size)))" };

function touch(target: HTMLElement, type: string, x: number, y = 0, pointerType = "touch") {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, pointerId: 1, pointerType, isPrimary: true, clientX: x, clientY: y,
  }));
}

export const RowList: StoryObj = {
  render: () => {
    const t = useT();
    const [opened, setOpened] = createSignal(0);
    const [other, setOther] = createSignal("");
    const actions = {
      primary: () => setOpened(count => count + 1),
      swipe: { id: "remove", label: t("primitives-demo-remove"), danger: true, onSelect: () => setOther(t("patterns-demo-dismissed")) },
      menu: [{
        id: "details", label: t("patterns-demo-details"), icon: "head" as const,
        onSelect: () => setOther(t("patterns-demo-details")),
      }],
    };
    return <div style={narrow}><Stack>
      <div role="list"><For each={people.slice(0, 3)}>{(name, index) => <div role="listitem">
        <Row title={name} subtitle={index() === 1 ? t("primitives-demo-long") : undefined}
          leading={<Icon name="head" />} meta={<Text size="caption">{t("primitives-demo-first")}</Text>}
          trailing={<Pill>{t("primitives-demo-second")}</Pill>} actions={actions}
          disabled={index() === 2} selected={index() === 1} />
      </div>}</For></div>
      <output data-count-log>{opened()}</output>
      <output data-action-log>{other()}</output>
    </Stack></div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    const row = canvas.getByRole("button", { name: "mara" });
    const count = () => canvasElement.querySelector("[data-count-log]");
    await userEvent.click(row);
    await expect(count()).toHaveTextContent("1");
    await userEvent.keyboard("{Enter}");
    await expect(count()).toHaveTextContent("2");

    await userEvent.pointer({ keys: "[MouseRight]", target: row });
    await expect(await body.findByRole("menu")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(row).toHaveFocus());
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const details = await body.findByRole("menuitem", { name: "details" });
    await waitFor(() => expect(details).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await expect(canvasElement.querySelector("[data-action-log]")).toHaveTextContent("details");
    await waitFor(() => expect(row).toHaveFocus());
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true }));
    await expect(await body.findByRole("menu")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // deliver pointer events in Chromium, including the click that browsers may emit after pointerup.
    for (const pointer of ["mouse", "touch"]) {
      touch(row, "pointerdown", 120, 0, pointer);
      touch(row, "pointermove", 45, 1, pointer);
      touch(row, "pointerup", 45, 1, pointer);
      if (pointer === "mouse") await expect(canvas.queryByRole("button", { name: "remove" })).not.toBeInTheDocument();
    }
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await expect(count()).toHaveTextContent("2");
    await userEvent.click(await canvas.findByRole("button", { name: "remove" }));
    await expect(canvasElement.querySelector("[data-action-log]")).toHaveTextContent("dismissed");
    await expect(row).toHaveFocus();

    touch(row, "pointerdown", 60);
    touch(row, "pointermove", 57, 60);
    touch(row, "pointercancel", 57, 60);
    await expect(canvas.queryByRole("button", { name: "remove" })).not.toBeInTheDocument();
    const rect = row.getBoundingClientRect();
    touch(row, "pointerdown", rect.x + 10, rect.y + 10);
    await expect(await body.findByRole("menu", {}, { timeout: 1600 })).toBeVisible();
    touch(row, "pointerup", rect.x + 10, rect.y + 10);
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await expect(count()).toHaveTextContent("2");
  }),
};

export const ScreenLayout: StoryObj = {
  name: "Screen",
  render: () => {
    const t = useT();
    const [back, setBack] = createSignal(false);
    return <div style={{ ...narrow, "block-size": "calc(7 * var(--hx-control-size))" }}>
      <Screen title={t("patterns-demo-details")} onBack={() => setBack(true)}
        stickyTop={<Text data-sticky-top>{t("primitives-demo-first")}</Text>}
        stickyBottom={<Text data-sticky-bottom>{t("primitives-demo-second")}</Text>}
        actions={<Button>{t("patterns-demo-actions")}</Button>}>
        <output>{back() ? t("primitives-back") : ""}</output>
        <For each={people}>{() => <Text as="p">{t("primitives-demo-long")}</Text>}</For>
      </Screen>
    </div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const header = canvas.getByRole("heading", { name: "details" });
    const footer = canvasElement.querySelector("[data-sticky-bottom]")!;
    const scroller = canvasElement.querySelector("[data-screen-body]")!;
    const top = header.getBoundingClientRect().top;
    const bottom = footer.getBoundingClientRect().bottom;
    scroller.scrollTop = scroller.scrollHeight;
    await expect(scroller.scrollTop).toBeGreaterThan(0);
    await expect(header.getBoundingClientRect().top).toBe(top);
    await expect(footer.getBoundingClientRect().bottom).toBe(bottom);
    await userEvent.click(canvas.getByRole("button", { name: "back" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("back");
  }),
};

export const SheetForm: StoryObj = {
  name: "Sheet",
  render: () => {
    const t = useT();
    const [value, setValue] = createSignal("");
    const [status, setStatus] = createSignal("");
    return <div style={narrow}>
      <Sheet title={t("patterns-demo-details")} cancelLabel={t("patterns-demo-cancel")}
        submitLabel={t("primitives-demo-action")} submitDisabled={!value()}
        submitting={status() === t("primitives-demo-done")} onSubmit={() => setStatus(t("primitives-demo-done"))}
        onCancel={() => { setStatus(t("patterns-demo-cancel")); setValue(""); }}>
        <TextField label={t("primitives-demo-search")} required value={value()} onInput={event => setValue(event.currentTarget.value)} />
        <output>{status()}</output>
      </Sheet>
    </div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const submit = canvas.getByRole("button", { name: "save" });
    await expect(submit).toBeDisabled();
    await userEvent.type(canvas.getByRole("textbox"), "mara");
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("status")).toHaveTextContent("saved");
    await expect(submit).toHaveAttribute("aria-busy", "true");
    await userEvent.click(canvas.getByRole("button", { name: "cancel" }));
    await expect(canvas.getByRole("status")).toHaveTextContent("cancel");
    await expect(canvas.getByRole("textbox")).toHaveValue("");
  }),
};

export const Search: StoryObj = {
  name: "SearchField",
  render: () => {
    const t = useT();
    const [query, setQuery] = createSignal("");
    return <div style={narrow}><Stack>
      <SearchField label={t("primitives-demo-search")} value={query()} onValueChange={setQuery}
        error={query() === "m" ? t("primitives-demo-error") : undefined} />
      <SearchField label={t("primitives-demo-disabled")} value={people[0]} onValueChange={() => {}} disabled />
    </Stack></div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = canvas.getByRole("searchbox", { name: "search" });
    await expect(canvas.getByRole("button", { name: "clear search" })).toBeDisabled();
    await userEvent.type(search, "m");
    await expect(search).toBeInvalid();
    const [clear] = canvas.getAllByRole("button", { name: "clear search" });
    await userEvent.click(clear);
    await expect(search).toHaveValue("");
    await expect(search).toHaveFocus();
    await expect(canvas.getByRole("button", { name: "clear search" })).toBeDisabled();
  }),
};

export const PillsOverflow: StoryObj = {
  name: "PillBar",
  render: () => {
    const t = useT();
    const [selected, setSelected] = createSignal([people[0]]);
    const options = people.map((label, index) => ({ id: label, label, disabled: index === 2 }));
    return <div style={narrow}>
      <PillBar label={t("patterns-demo-filter")} options={options} selected={selected()} multiple onSelectionChange={setSelected} />
    </div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bar = canvasElement.querySelector("[data-hx-pattern=overflow-bar]");
    await waitFor(() => expect(bar).toHaveAttribute("data-fade-end"));
    const first = canvas.getByRole("button", { name: "mara" });
    const last = canvas.getByRole("button", { name: "ren" });
    await userEvent.click(canvas.getByRole("button", { name: "niko" }));
    await expect(first).toHaveAttribute("aria-pressed", "true");
    await expect(canvas.getByRole("button", { name: "niko" })).toHaveAttribute("aria-pressed", "true");
    last.focus();
    await waitFor(() => expect(bar).toHaveAttribute("data-fade-start"));
    await waitFor(() => expect(bar).not.toHaveAttribute("data-fade-end"));
    await userEvent.keyboard("[Space]");
    await expect(last).toHaveAttribute("aria-pressed", "true");
  }),
};

type TabArgs = { count: number; manual?: boolean };

const tabsStory: StoryObj<TabArgs> = {
  args: { count: 9 },
  argTypes: { count: { control: "select", options: [3, 4, 9] } },
  render: args => {
    const t = useT();
    const [selected, setSelected] = createSignal("1");
    const tabs = () => people.slice(0, args.count).map((_, index) => ({
      id: String(index + 1), label: t("patterns-demo-tab", { number: index + 1 }),
      count: [0, 3, 107][index % 3], disabled: index === 2 && args.count > 3,
    }));
    return <div style={narrow}>
      <TabBar label={t("patterns-demo-tabs")} tabs={tabs()} selected={selected()}
        onSelect={setSelected} activationMode={args.manual ? "manual" : "automatic"}>
        {tab => <Text>{t("patterns-demo-tab", { number: Number(tab) })}</Text>}
      </TabBar>
    </div>;
  },
  play: autoplay(async ({ args: { count, manual }, canvasElement }) => {
    const canvas = within(canvasElement);
    const tabs = canvas.getAllByRole("tab");
    await expect(tabs).toHaveLength(count);
    await expect(tabs.filter(tab => tab.tabIndex === 0 && !tab.hasAttribute("disabled"))).toEqual([tabs[0]]);
    tabs[0].focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(tabs[1]).toHaveFocus();
    if (manual) {
      await expect(tabs[0]).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{Enter}");
    }
    await expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    const indicator = getComputedStyle(tabs[1]);
    await expect(indicator.borderEndStartRadius).toBe("0px");
    await expect(indicator.borderEndEndRadius).toBe("0px");
    await userEvent.keyboard("{End}");
    await expect(tabs[count - 1]).toHaveFocus();
    if (manual) await userEvent.keyboard("[Space]");
    await expect(canvas.getByRole("tabpanel")).toHaveTextContent(new RegExp(`view \\D*${count}\\D*$`));
    if (count === 9) {
      const bar = canvasElement.querySelector("[data-hx-pattern=overflow-bar]");
      await waitFor(() => expect(bar).toHaveAttribute("data-fade-start"));
      await waitFor(() => expect(bar).not.toHaveAttribute("data-fade-end"));
    }
    await userEvent.keyboard("{Home}");
    await expect(tabs[0]).toHaveFocus();
    if (count > 3) {
      // the third tab is disabled, so two steps right land on the fourth.
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      await expect(tabs[3]).toHaveFocus();
    }
  }),
};

export const Tabs: StoryObj<TabArgs> = {
  ...tabsStory,
  name: "TabBar",
  parameters: { docs: { description: { story: "pick how many tabs with the `count` control; nine overflow and fade at the edges. the third tab is disabled when there are more than three." } } },
};
export const ManualTabs: StoryObj<TabArgs> = {
  ...tabsStory,
  name: "TabBar with manual activation",
  args: { count: 4, manual: true },
  parameters: { docs: { description: { story: "arrow keys only move focus; enter or space selects the focused tab." } } },
};

export const Accordion: StoryObj = {
  name: "AccordionSection",
  render: () => {
    const t = useT();
    const [expanded, setExpanded] = createSignal(false);
    return <div style={narrow}><Stack>
      <AccordionSection title={t("patterns-demo-details")} count={3} expanded={expanded()} onExpandedChange={setExpanded}>
        <Text>{t("primitives-demo-long")}</Text>
      </AccordionSection>
      <AccordionSection title={t("primitives-demo-disabled")} expanded={false} onExpandedChange={() => {}} disabled />
    </Stack></div>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("button", { name: /details/ });
    const controlled = canvasElement.ownerDocument.getElementById(toggle.getAttribute("aria-controls")!);
    await expect(controlled).not.toBeVisible();
    // the count is a plain dimmed tally, not a badge.
    await expect(toggle.querySelector("[data-accordion-count] [aria-hidden]")).toHaveTextContent("(3)");
    await expect(toggle.querySelector('[data-hxp="badge-count"]')).toBeNull();
    toggle.focus();
    await userEvent.keyboard("[Space]");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(controlled).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect(controlled).not.toBeVisible();
  }),
};

function menuStory(context: boolean): StoryObj {
  return {
    render: () => {
      const t = useT();
      const [status, setStatus] = createSignal("");
      const items = [
        { id: "save", label: t("primitives-demo-action"), onSelect: () => setStatus(t("primitives-demo-done")) },
        { id: "disabled", label: t("primitives-demo-disabled"), disabled: true, onSelect: () => {} },
        { id: "remove", label: t("primitives-demo-remove"), danger: true, onSelect: () => setStatus(t("patterns-demo-dismissed")) },
      ];
      return <Stack>
        {context
          ? <ContextMenu items={items}>{t("patterns-demo-actions")}</ContextMenu>
          : <Menu label={t("patterns-demo-actions")} items={items} icon="more" />}
        <output>{status()}</output>
      </Stack>;
    },
    play: autoplay(async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      const body = within(canvasElement.ownerDocument.body);
      const trigger = canvas.getByRole("button", { name: "actions" });
      trigger.focus();
      await userEvent.keyboard(context ? "{Shift>}{F10}{/Shift}" : "{ArrowDown}");
      await expect(await body.findByRole("menu")).toBeVisible();
      await waitFor(() => expect(body.getByRole("menuitem", { name: "save" })).toHaveFocus());
      await userEvent.keyboard("{ArrowDown}");
      await expect(body.getByRole("menuitem", { name: "remove" })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect(canvas.getByRole("status")).toHaveTextContent("dismissed");
      await waitFor(() => expect(trigger).toHaveFocus());
      await userEvent.keyboard(context ? "{Shift>}{F10}{/Shift}" : "{ArrowDown}");
      await expect(await body.findByRole("menu")).toBeVisible();
      // leave the menu mounted so the Storybook axe check sees the overlay.
    }),
  };
}

export const ActionMenu: StoryObj = { name: "Menu", ...menuStory(false) };
export const RowContextMenu: StoryObj = { name: "ContextMenu", ...menuStory(true) };

export const HoverPreview: StoryObj = {
  name: "HoverCard",
  render: () => {
    const t = useT();
    return <HoverCard label={t("patterns-demo-details")} trigger={t("patterns-demo-details")}>
      <Button>{t("primitives-demo-action")}</Button>
    </HoverCard>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    const trigger = canvas.getByRole("button", { name: "details" });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    const card = await body.findByRole("region", { name: "details" });
    await waitFor(() => expect(card).toHaveFocus());
    await userEvent.tab();
    await expect(within(card).getByRole("button", { name: "save" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body.queryByRole("region", { name: "details" })).not.toBeInTheDocument());
    await expect(trigger).toHaveFocus();
    await userEvent.hover(trigger);
    await expect(await body.findByRole("region", { name: "details" })).toBeVisible();
  }),
};

export const Person: StoryObj = {
  name: "PersonRef",
  render: () => {
    const t = useT();
    const [opened, setOpened] = createSignal(false);
    const avatar = () => <AvatarWithStatus presence="online"><Icon name="head" /></AvatarWithStatus>;
    return <Stack>
      <PersonRef name={people[0]} avatar={avatar()} onOpenPerson={() => setOpened(true)} card={openPerson =>
        <PersonRefCard name={people[0]} avatar={avatar()} summary={t("primitives-demo-long")}
          apps={["freqhole", "skein", "playlistz", "midden"]} groups={["listening club"]} onOpenPerson={openPerson} />} />
      <output>{opened() ? t("patterns-demo-opened") : ""}</output>
    </Stack>;
  },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    const trigger = canvas.getByRole("button", { name: "mara" });
    const card = async () => within(await body.findByRole("region", { name: "mara" }));

    // a pointer opens the card on hover.
    await userEvent.hover(trigger);
    await expect((await card()).getByText("listening club")).toBeVisible();
    await userEvent.unhover(trigger);
    await waitFor(() => expect(body.queryByRole("region", { name: "mara" })).not.toBeInTheDocument());

    // a touch opens it on tap.
    touch(trigger, "pointerenter", 10);
    touch(trigger, "pointerdown", 10);
    touch(trigger, "pointerup", 10);
    trigger.dispatchEvent(new PointerEvent("click", { bubbles: true, detail: 1, pointerType: "touch" }));
    const tapped = await card();
    await expect(tapped.getByText("listening club")).toBeVisible();
    await expect(tapped.getByText("playlistz")).toBeVisible();
    await expect(tapped.queryByText("midden")).not.toBeInTheDocument();
    await userEvent.click(body.getByRole("region", { name: "mara" }).querySelector<HTMLElement>("[data-person-summary]")!);
    await expect(canvas.getByRole("status")).toHaveTextContent("profile opened");
  }),
};
