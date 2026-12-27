import {
  ActionRow, BackButton, Badge, BadgeCount, Button, Checkbox, Divider, Heading, Icon, IconButton, Inline, Loading, Pill,
  PrimitiveEmptyState, RadioList as List, SegmentedControl as Segments, Stack, Switch as Toggle, Text,
  TextField, Toast, Tooltip, useT, type IconName,
} from "@freqhole/haruspex/solid/ui";
import { createSignal, For } from "solid-js";
import type { StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

export default { title: "Components/primitives" };

export const Tokens: StoryObj = {
  render: () => {
    const t = useT();
    return <Stack gap="lg">
      <Heading level={1}>{t("primitives-demo-token", { name: "tokens" })}</Heading>
      <For each={[
        ["font", ["caption", "label", "body", "title", "heading", "display"]],
        ["gap", ["xs", "sm", "md", "lg"]],
        ["inset", ["sm", "md", "lg"]],
        ["section", ["sm", "md", "lg"]],
        ["radius", ["none", "sm", "lg", "full"]],
        ["surface", ["panel", "raised", "inset"]],
        ["border", ["thin", "focus"]],
        ["motion", ["none", "fast", "normal", "slow"]],
      ] as const}>{([family, values]) => <Stack>
        <Heading level={2} size="title">{t("primitives-demo-token", { name: family })}</Heading>
        <Inline><For each={values}>{value => {
          const name = `--hx-${family}-${value}`;
          const token = `var(${name})`;
          return <Text style={{
            padding: ["gap", "inset", "section"].includes(family) ? token : "var(--hx-inset-sm)",
            background: family === "surface" ? token : "var(--hx-surface-panel)",
            "border-radius": family === "radius" ? token : undefined,
            border: `${family === "border" ? token : "var(--hx-border-thin)"} solid var(--hx-border)`,
            "font-size": family === "font" ? token : undefined,
            "transition-duration": family === "motion" ? token : undefined,
          }}>{t("primitives-demo-token", { name })}</Text>;
        }}</For></Inline>
      </Stack>}</For>
    </Stack>;
  },
};

export const TypographyText: StoryObj = {
  name: "Text",
  render: () => {
    const t = useT();
    return <Stack>
      <Text size="caption">{t("primitives-demo-action")}</Text>
      <Text size="label" tone="muted">{t("primitives-demo-disabled")}</Text>
      <Text tone="danger">{t("primitives-demo-error")}</Text>
      <Text as="p" size="title">{t("primitives-demo-long")}</Text>
    </Stack>;
  },
};

export const TypographyHeading: StoryObj = {
  name: "Heading",
  render: () => {
    const t = useT();
    return <Stack>
      <Heading level={1} size="display">{t("primitives-demo-long")}</Heading>
      <Heading level={2}>{t("primitives-demo-action")}</Heading>
      <Heading level={3} size="title">{t("primitives-demo-disabled")}</Heading>
    </Stack>;
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByRole("heading").map(element => element.tagName)).toEqual(["H1", "H2", "H3"]);
  },
};

async function activate(canvasElement: HTMLElement, role: "button" | "checkbox" | "switch" = "button") {
  const element = within(canvasElement).getAllByRole(role)[0];
  await userEvent.tab();
  await expect(element).toHaveFocus();
  await userEvent.keyboard(role === "button" ? "{Enter}" : "[Space]");
  return element;
}

export const Buttons: StoryObj = {
  name: "Button",
  render: () => {
    const t = useT();
    const [pressed, setPressed] = createSignal(false);
    return <Inline>
      <Button variant="primary" aria-pressed={pressed()} onClick={() => setPressed(!pressed())}>{t("primitives-demo-action")}</Button>
      <Button>{t("primitives-demo-action")}</Button>
      <Button variant="danger">{t("primitives-demo-remove")}</Button>
      <Button variant="ghost">{t("primitives-demo-long")}</Button>
      <Button disabled>{t("primitives-demo-disabled")}</Button>
      <Button loading>{t("ui-loading")}</Button>
    </Inline>;
  },
  play: async ({ canvasElement }) => {
    const button = await activate(canvasElement);
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await userEvent.hover(button);
    await userEvent.keyboard("[Space]");
    await expect(button).toHaveAttribute("aria-pressed", "false");
  },
};

export const IconButtons: StoryObj = {
  name: "IconButton",
  render: () => {
    const t = useT();
    const [pressed, setPressed] = createSignal(false);
    return <Inline>
      <IconButton icon="bell" label={t("primitives-demo-notifications")} aria-pressed={pressed()} onClick={() => setPressed(!pressed())} />
      <IconButton icon="close" label={t("primitives-demo-disabled")} disabled />
      <IconButton icon="plus" label={t("ui-loading")} loading />
    </Inline>;
  },
  play: async ({ canvasElement }) => {
    await expect(await activate(canvasElement)).toHaveAttribute("aria-pressed", "true");
  },
};

export const LoadingPattern: StoryObj = {
  name: "Loading",
  render: () => {
    const t = useT();
    return <Stack gap="lg">
      <Inline><Text>{t("ui-loading")}</Text><Loading /></Inline>
      <Loading variant="skeleton" rows={4} />
    </Stack>;
  },
};

export const ActionRows: StoryObj = {
  name: "ActionRow",
  render: () => {
    const t = useT();
    return <ActionRow label={t("primitives-demo-long")} detail={t("primitives-demo-empty-detail")}
      leading={<Icon name="head" />} actions={<><Button>{t("primitives-demo-action")}</Button><Button disabled>{t("primitives-demo-disabled")}</Button></>} />;
  },
  play: async ({ canvasElement }) => { await activate(canvasElement); },
};

export const TextFields: StoryObj = {
  name: "TextField",
  render: () => {
    const t = useT();
    const [value, setValue] = createSignal("");
    let input!: HTMLInputElement;
    return <Stack>
      <TextField ref={element => { input = element; }} type="search" label={t("primitives-demo-search")} placeholder={t("primitives-demo-placeholder")}
        value={value()} onInput={event => setValue(event.currentTarget.value)} prefix={<Icon name="search" />}
        error={value().length > 0 && value().length < 3 ? t("primitives-demo-error") : undefined}
        suffix={<IconButton icon="close" label={t("primitives-demo-clear")} disabled={!value()}
          onClick={() => { setValue(""); input.focus(); }} />} />
      <TextField label={t("primitives-demo-disabled")} disabled />
      <TextField label={t("primitives-demo-long")} error={t("primitives-demo-error")} />
    </Stack>;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = canvas.getByRole("searchbox");
    await userEvent.tab();
    await expect(search).toHaveFocus();
    await userEvent.keyboard("ab");
    await expect(search).toHaveAttribute("aria-invalid", "true");
    await userEvent.tab();
    await expect(canvas.getByRole("button")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(search).toHaveValue("");
    await expect(search).toHaveFocus();
  },
};

function Choices(props: { segmented?: boolean }) {
  const t = useT();
  const [value, setValue] = createSignal("one");
  const Choice = props.segmented ? Segments : List;
  return <Choice label={t("primitives-demo-choice")} value={value()} onChange={setValue}
    options={[
      { value: "one", label: t("primitives-demo-first") },
      { value: "skip", label: t("primitives-demo-disabled"), disabled: true },
      { value: "two", label: t("primitives-demo-second") },
      { value: "long", label: t("primitives-demo-long") },
    ]} />;
}

const radioKeyboard: StoryObj["play"] = async ({ canvasElement }) => {
  const radios = within(canvasElement).getAllByRole("radio");
  await userEvent.tab();
  await expect(radios[0]).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect(radios[2]).toHaveFocus();
  await expect(radios[2]).toBeChecked();
};

export const SegmentedControl: StoryObj = { render: () => <Choices segmented />, play: radioKeyboard };
export const RadioList: StoryObj = { render: () => <Choices />, play: radioKeyboard };

function CheckExamples(props: { toggle?: boolean }) {
  const t = useT();
  const [checked, setChecked] = createSignal(false);
  const Control = props.toggle ? Toggle : Checkbox;
  return <Stack>
    <Control label={t("primitives-demo-action")} checked={checked()} onChange={setChecked} />
    <Control label={t("primitives-demo-long")} checked />
    <Control label={t("primitives-demo-disabled")} disabled />
  </Stack>;
}

export const Checkboxes: StoryObj = {
  name: "Checkbox",
  render: () => <CheckExamples />,
  play: async ({ canvasElement }) => { await expect(await activate(canvasElement, "checkbox")).toBeChecked(); },
};

export const Switch: StoryObj = {
  render: () => <CheckExamples toggle />,
  play: async ({ canvasElement }) => { await expect(await activate(canvasElement, "switch")).toBeChecked(); },
};

export const Badges: StoryObj = {
  name: "Badge",
  render: () => {
    const t = useT();
    return <Inline><For each={["neutral", "accent", "success", "warning", "danger"] as const}>{tone =>
      <Badge tone={tone}>{t(tone === "danger" ? "primitives-demo-error" : "primitives-demo-done")}</Badge>
    }</For><Badge>{t("primitives-demo-long")}</Badge></Inline>;
  },
};

export const Pills: StoryObj = {
  name: "Pill",
  render: () => {
    const t = useT();
    return <Inline><Pill>{t("primitives-demo-done")}</Pill><Pill>{t("primitives-demo-long")}</Pill></Inline>;
  },
};

export const BadgeCounts: StoryObj = {
  name: "BadgeCount",
  render: () => {
    const t = useT();
    return <Inline gap="lg">
      <BadgeCount count={0}><IconButton icon="bell" label={t("primitives-demo-notifications")} /></BadgeCount>
      <BadgeCount count={4} offset="none"><IconButton icon="bell" label={t("primitives-demo-notifications")} /></BadgeCount>
      <BadgeCount count={102}><IconButton icon="bell" label={t("primitives-demo-notifications")} /></BadgeCount>
      <BadgeCount count={102} max={9} offset="inset"><IconButton icon="bell" label={t("primitives-demo-notifications")} /></BadgeCount>
    </Inline>;
  },
  play: async ({ canvasElement }) => { await activate(canvasElement); },
};

export const BackButtons: StoryObj = {
  name: "BackButton",
  render: () => <Stack><BackButton /><BackButton disabled /></Stack>,
  play: async ({ canvasElement }) => { await activate(canvasElement); },
};

export const Dividers: StoryObj = {
  name: "Divider",
  render: () => {
    const t = useT();
    return <Stack><Text>{t("primitives-demo-first")}</Text><Divider />
      <Inline><Text>{t("primitives-demo-first")}</Text><Divider orientation="vertical" /><Text>{t("primitives-demo-second")}</Text></Inline>
    </Stack>;
  },
};

export const Stacks: StoryObj = {
  name: "Stack",
  render: () => {
    const t = useT();
    return <Stack gap="lg"><Text>{t("primitives-demo-first")}</Text><Text>{t("primitives-demo-long")}</Text></Stack>;
  },
};

export const Inlines: StoryObj = {
  name: "Inline",
  render: () => {
    const t = useT();
    return <Inline gap="lg" align="baseline"><Text size="title">{t("primitives-demo-first")}</Text><Text>{t("primitives-demo-long")}</Text></Inline>;
  },
};

export const EmptyState: StoryObj = {
  render: () => {
    const t = useT();
    return <PrimitiveEmptyState level={1} heading={t("primitives-demo-empty")} detail={t("primitives-demo-empty-detail")}
      illustration={<Icon name="three-heads" />} action={<Button variant="primary">{t("primitives-demo-action")}</Button>} />;
  },
  play: async ({ canvasElement }) => { await activate(canvasElement); },
};

export const Toasts: StoryObj = {
  name: "Toast",
  render: () => {
    const t = useT();
    const [open, setOpen] = createSignal(true);
    return <Stack>
      <Toast tone="success" message={open() ? t("primitives-demo-done") : undefined} onDismiss={() => setOpen(false)} />
      <Toast message={t("primitives-demo-long")} />
      <Toast tone="danger" message={t("primitives-demo-error")} />
    </Stack>;
  },
  play: async ({ canvasElement }) => {
    await activate(canvasElement);
    await expect(within(canvasElement).getAllByRole("status")[0]).toBeEmptyDOMElement();
  },
};

export const Tooltips: StoryObj = {
  name: "Tooltip",
  render: () => {
    const t = useT();
    return <Tooltip description={t("primitives-demo-tooltip")}>{t("primitives-demo-action")}</Tooltip>;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.tab();
    const tooltip = await canvas.findByRole("tooltip");
    await expect(canvas.getByRole("button")).toHaveAttribute("aria-describedby", tooltip.id);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvas.queryByRole("tooltip")).toBeNull());
    await userEvent.tab({ shift: true });
    await userEvent.tab();
    await canvas.findByRole("tooltip");
  },
};

export const Icons: StoryObj = {
  name: "Icon",
  render: () => {
    const t = useT();
    const icons = {
      "chevron-left": true, "chevron-right": true, "chevron-up": true, "chevron-down": true,
      search: true, close: true, plus: true, head: true, "three-heads": true, more: true,
      copy: true, cog: true, bell: true, expand: true, contract: true, send: true,
      "check-all": true, reply: true, edit: true, trash: true, smile: true,
    } satisfies Record<IconName, true>;
    const iconNames = Object.keys(icons) as IconName[];
    return <Inline><For each={iconNames}>{name => <Icon name={name} label={t("primitives-demo-token", { name })} />}</For></Inline>;
  },
};
