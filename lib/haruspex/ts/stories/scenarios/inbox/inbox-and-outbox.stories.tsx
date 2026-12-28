import {
  InboxList, memorySource, UiI18nProvider, useT,
  type InboxFilter, type InboxListProps, type InboxRowView,
} from "@freqhole/haruspex/solid/ui";
import { createMemo, createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const now = Date.parse("2026-12-25T00:00:00Z");
const earlier = (minutes: number) => now - minutes * 60_000;
const apps = [{ id: "freqhole", label: "freqhole" }, { id: "canvas", label: "canvas" }];
const { sluggo, oona, irma, rollo } = people;

function request(id: string, person: typeof sluggo, status: "pending" | "accepted" | "declined", minutes: number): InboxRowView {
  return {
    id, category: "incoming", kind: "friend-request", from: person, summary: { key: "inbox-summary-friend" },
    createdAt: earlier(minutes), state: status === "pending" ? "unread" : "resolved",
    request: { id, person, direction: "incoming", status, introduction: "record club next week?", relayed: true },
  };
}

function share(id: string, app: string, title: string, minutes: number, state: InboxRowView["state"] = "unread"): InboxRowView {
  return {
    id, category: "shares", kind: "share", app, from: oona, summary: { key: "inbox-summary-share", values: { title } },
    createdAt: earlier(minutes), state, target: { id },
  };
}

function outgoing(status: NonNullable<InboxRowView["outbox"]>["status"], minutes: number): InboxRowView {
  return {
    id: status, category: "outgoing", kind: "group-invite", summary: { key: "inbox-summary-group" },
    createdAt: earlier(minutes), state: "read", target: { id: status },
    outbox: {
      status, target: rollo, firstSentAt: earlier(minutes), attempts: status === "failed" ? 8 : 2,
      nextAttemptAt: status === "waiting" ? earlier(-5) : undefined,
    },
  };
}

const small = [
  request("accepted", irma, "accepted", 50), share("poster", "canvas", "tape swap poster", 8, "read"),
  request("review", sluggo, "pending", 2), outgoing("pending", 12),
  request("declined", rollo, "declined", 20), share("mix", "freqhole", "winter mix", 4),
  { id: "group", kind: "group-invite", category: "incoming", summary: { key: "inbox-summary-group" },
    state: "unread", from: irma, createdAt: earlier(6), target: { id: "group" } } satisfies InboxRowView,
];

const includes = (filter: InboxFilter, entry: InboxRowView) => {
  if (entry.state === "dismissed") return false;
  const handled = entry.state === "resolved" || entry.state === "ignored";
  return (!handled || filter.handled)
    && (!filter.handled || filter.categories.length > 0 || handled)
    && (!filter.categories.length || filter.categories.includes(entry.category))
    && (!filter.apps.length || !!entry.app && filter.apps.includes(entry.app))
    && (!filter.unread || entry.state === "unread");
};

type Args = { count: number; retries?: boolean; inboxMax?: number } & Pick<InboxListProps, "onOpen" | "act"> & NonNullable<InboxListProps["outbox"]>;

function FakeInbox(props: Args) {
  const t = useT();
  const [entries, setEntries] = createSignal<readonly InboxRowView[]>(
    (props.retries ? [outgoing("pending", 2), outgoing("waiting", 4), outgoing("failed", 6), outgoing("delivered", 8)]
      : props.count === 7 ? small : Array.from({ length: props.count }, (_, i) => share(`share-${i}`, apps[i % 2]!.id, `mix ${i + 1}`, i + 1)))
      .slice().sort((a, b) => b.createdAt - a.createdAt),
  );
  const update = (id: string, change: (entry: InboxRowView) => InboxRowView) =>
    setEntries(items => items.map(item => item.id === id ? change(item) : item));
  const setState: InboxListProps["setState"] = (id, state) => { update(id, item => ({ ...item, state })); };
  const actionable = createMemo(() => entries().filter(item =>
    item.state !== "dismissed" && (item.request?.status === "pending" || item.kind === "group-invite" && item.category === "incoming")).length);
  return <main><UiI18nProvider translate={t} locale="en-US" timeZone="UTC" now={() => now}>
    <InboxList apps={apps} actionable={actionable()} onOpen={props.onOpen} setState={setState}
      limits={props.inboxMax === undefined ? undefined : {
        effective: { inboxItems: props.inboxMax },
        current: { inboxItems: entries().filter(item => item.state !== "dismissed").length },
      }}
      list={filter => memorySource(createMemo(() => entries().filter(entry => includes(filter, entry))), {
        chunk: props.inboxMax === undefined ? 20 : props.count,
      })}
      act={async (id, action) => {
        await props.act(id, action);
        update(id, item => ({ ...item, state: "resolved", request: item.request && {
          ...item.request, status: action === "accept" ? "accepted" : action === "decline" ? "declined" : "ignored",
        } as InboxRowView["request"] }));
      }} dismissAll={filter => {
        const dismissed = new Map(entries().filter(entry => includes(filter, entry)).map(entry => [entry.id, entry.state]));
        setEntries(items => items.map(item => dismissed.has(item.id) ? { ...item, state: "dismissed" } : item));
        return { undoMs: 15_000, undo: () => {
          setEntries(items => items.map(item => item.state === "dismissed" && dismissed.has(item.id)
            ? { ...item, state: dismissed.get(item.id)! } : item));
        } };
      }} outbox={{
        retry: async id => {
          await props.retry(id);
          update(id, entry => ({ ...entry, outbox: entry.outbox && { ...entry.outbox, status: "pending", attempts: entry.outbox.attempts + 1 } }));
        },
        cancel: async id => {
          await props.cancel(id);
          update(id, entry => ({ ...entry, outbox: entry.outbox && { ...entry.outbox, status: "cancelled" } }));
        },
      }} />
  </UiI18nProvider></main>;
}

const meta = {
  title: "Scenarios/Inbox/Inbox and outbox",
  args: { count: 7, onOpen: fn(), act: fn(), retry: fn(), cancel: fn() },
  argTypes: { count: { control: "select", options: [7, 60, 10_000] } },
  render: args => <FakeInbox {...args} />,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: autoplay(async ({ canvasElement, args, globals }) => {
    if (args.count !== 7) return;
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const button = (name: string) => canvas.getByRole("button", { name });
    const mix = t("inbox-summary-share", { title: "winter mix" });
    const poster = t("inbox-summary-share", { title: "tape swap poster" });
    await expect(canvas.getByText(t("inbox-actionable", { count: 2 }))).toBeInTheDocument();
    await expect(canvas.getAllByRole("listitem")[0]).toHaveTextContent(sluggo.name);
    await expect(canvas.queryByText(irma.name)).toBeVisible();
    await expect(canvas.getAllByRole("listitem")).toHaveLength(5);
    await expect(canvas.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "5");
    canvas.getAllByRole("listitem")[0]!.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(canvas.getAllByRole("listitem")[1]).toHaveFocus();
    await userEvent.click(button(t("inbox-filter-handled")));
    await expect(canvas.getAllByRole("listitem")).toHaveLength(2);
    await userEvent.click(button(t("inbox-filter-handled")));

    canvas.getAllByRole("listitem")[0]!.focus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByText(t("requests-card-arrived-relay"))).toBeVisible();
    await expect(canvas.getByText("record club next week?")).toBeVisible();
    await userEvent.click(button(t("requests-action-accept")));
    await expect(args.act).toHaveBeenCalledWith("review", "accept");
    await expect(canvas.getByText(t("inbox-actionable", { count: 1 }))).toBeInTheDocument();

    await userEvent.click(button(t("inbox-shares")));
    await userEvent.click(button(t("inbox-share-unread")));
    await userEvent.click(button("canvas"));
    await expect(canvas.getByText(t("inbox-empty-filtered"))).toBeVisible();
    await userEvent.click(button("freqhole"));
    await userEvent.click(button(mix));
    await expect(args.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "mix", target: { id: "mix" } }));
    await expect(canvas.getByText(t("inbox-empty-filtered"))).toBeVisible();
    await userEvent.click(button(t("inbox-share-unread")));
    await userEvent.click(button("canvas"));

    button(mix).closest<HTMLElement>("[data-index]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const menu = within(canvasElement.ownerDocument.body);
    await expect(await menu.findByRole("menuitem", { name: t("inbox-open") })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: t("inbox-action-dismiss") })).toBeVisible();
    await userEvent.click(menu.getByRole("menuitem", { name: t("inbox-dismiss-filter") }));
    await expect(canvas.getByText(t("inbox-dismiss-confirm"))).toBeVisible();
    await userEvent.click(button(t("inbox-dismiss-filter")));
    await expect(canvas.getByText(t("inbox-dismissed-filter"))).toBeVisible();
    await expect(canvas.queryByText(poster)).toBeNull();
    await userEvent.click(button(t("inbox-share-undo")));
    await expect(button(mix)).toBeVisible();
    await userEvent.click(button("freqhole"));
    await expect(button(poster)).toBeVisible();

    const trigger = button(poster);
    const pointer = { bubbles: true, pointerType: "touch", pointerId: 7, isPrimary: true, clientY: 10 };
    trigger.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 100 }));
    trigger.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 15 }));
    await userEvent.click(button(t("inbox-action-dismiss")));
    await expect(canvas.queryByText(poster)).toBeNull();
  }),
};

export const TenThousandEntries: Story = {
  args: { count: 10_000 },
  play: autoplay(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    const list = canvas.getByRole("list");
    const viewport = list.closest<HTMLElement>("[data-list-viewport]")!;
    await expect(list).toHaveAttribute("data-windowed", "true");
    viewport.scrollTop = viewport.scrollHeight;
    await waitFor(() => expect(Number(canvas.getAllByRole("listitem").at(-1)?.getAttribute("aria-posinset"))).toBeGreaterThan(20));
    await expect(canvas.getAllByRole("listitem").length).toBeLessThan(30);
    await expect(canvas.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "10000");
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-menu") }));
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("menuitem", { name: t("inbox-dismiss-filter") }));
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-dismiss-filter") }));
    await expect(canvas.getByText(t("inbox-empty-all"))).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-share-undo") }));
    await expect(canvas.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "10000");
  }),
};

export const FiveThousandAtLimit: Story = {
  args: { count: 5_000, inboxMax: 5_000 },
  play: autoplay(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    const notice = t("limits-inbox-items", { max: 5_000 });
    await expect(canvas.getByRole("status")).toHaveTextContent(notice);
    const list = canvas.getByRole("list");
    const viewport = list.closest<HTMLElement>("[data-list-viewport]")!;
    await expect(list).toHaveAttribute("data-windowed", "true");
    viewport.scrollTop = viewport.scrollHeight * 0.5;
    await waitFor(() => expect(Number(canvas.getAllByRole("listitem").at(-1)?.getAttribute("aria-posinset"))).toBeGreaterThan(2_000));
    await expect(canvas.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "5000");
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-menu") }));
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("menuitem", { name: t("inbox-dismiss-filter") }));
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-dismiss-filter") }));
    await expect(canvas.queryByText(notice)).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-share-undo") }));
    await expect(canvas.getByText(notice)).toBeVisible();
  }),
};

export const RetryStates: Story = {
  args: { retries: true },
  play: autoplay(async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-filter-outgoing") }));
    const [pending, waiting, failed, delivered] = canvas.getAllByRole("listitem");
    await expect(pending).toHaveTextContent(t("inbox-outbox-pending"));
    await expect(waiting).toHaveTextContent(t("inbox-outbox-next", { when: "in 5 minutes" }));
    await expect(failed).toHaveTextContent(t("inbox-outbox-failed"));
    await expect(delivered).toHaveTextContent(t("inbox-outbox-delivered"));
    await expect(within(delivered!).queryByText(t("inbox-outbox-retry"))).toBeNull();
    await userEvent.click(within(failed!).getByRole("button", { name: t("inbox-outbox-retry") }));
    await expect(args.retry).toHaveBeenCalledWith("failed");
    await expect(failed).toHaveTextContent(t("inbox-outbox-attempts", { count: 9 }));
    await userEvent.pointer({ keys: "[MouseRight]", target: within(waiting!).getByRole("button", { name: t("inbox-summary-group") }) });
    const menu = within(canvasElement.ownerDocument.body);
    await expect(await menu.findByRole("menuitem", { name: t("inbox-outbox-retry") })).toBeVisible();
    await userEvent.click(menu.getByRole("menuitem", { name: t("inbox-outbox-cancel") }));
    await expect(args.cancel).toHaveBeenCalledWith("waiting");
    await expect(waiting).toHaveTextContent(t("inbox-outbox-cancelled"));
  }),
};
