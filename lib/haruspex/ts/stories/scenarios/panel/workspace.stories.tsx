import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import { WelcomePanel } from "../welcome/welcome-panel";

const meta = {
  title: "Scenarios/Panel/Workspace",
  parameters: {
    layout: "fullscreen",
    haruspex: { flow: "panel", needs: [], edgeToEdge: true },
    docs: { description: { story: "nancy's sample identity in the wide workspace: one sidebar list with a pinned search, a footer for profile, notifications and settings, and details in the pane." } },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop: Story = {
  render: () => <WelcomePanel workspace />,
  play: async context => {
    // the checks run at a fixed size; afterwards the story fills the canvas again, pass or fail.
    const frame = await waitFor(() => {
      const element = context.canvasElement.querySelector<HTMLElement>(".sb-welcome");
      if (!element) throw new Error("welcome frame is missing");
      return element;
    });
    frame.style.inlineSize = "800px";
    frame.style.blockSize = "40rem";
    try {
      await desktopFlow(context, frame);
    } finally {
      frame.style.inlineSize = "";
      frame.style.blockSize = "";
    }
  },
};

async function desktopFlow(context: Parameters<NonNullable<Story["play"]>>[0], frame: HTMLElement) {
    const canvas = within(context.canvasElement);
    const t = storyTranslator(context.globals.locale);
    const pane = within(await waitFor(() => {
      const element = context.canvasElement.querySelector<HTMLElement>(".hx-workspace__pane:not([hidden])");
      if (!element) throw new Error("wide workspace is missing");
      return element;
    }, { timeout: 30000 }));
    const sidebar = await canvas.findByRole("region", { name: /nancy.*social panel/i });
    const list = within(sidebar);
    // the sidebar stays in its column instead of spilling over the pane.
    await expect(sidebar.getBoundingClientRect().right)
      .toBeLessThanOrEqual(context.canvasElement.querySelector<HTMLElement>(".hx-workspace__pane:not([hidden])")!.getBoundingClientRect().left + 1);
    const outlet = context.canvasElement.querySelector<HTMLElement>(".hx-workspace__outlet")!;
    // the hidden attribute alone does not prove the tab strip is gone, so check its computed display.
    const strip = sidebar.querySelector<HTMLElement>('[data-hx-pattern="overflow-bar"]:has([role="tablist"])')!;
    await expect(getComputedStyle(strip).display).toBe("none");
    await expect(list.queryByRole("heading", { name: t("friends-list-title") })).not.toBeInTheDocument();
    await expect(list.queryByRole("group", { name: t("chat-conversations") })).not.toBeInTheDocument();
    await expect(list.queryByRole("group", { name: t("friends-view-groups") })).not.toBeInTheDocument();
    await expect(list.getAllByRole("searchbox")).toHaveLength(1);
    const search = list.getByRole("searchbox", { name: t("directory-search") });
    const head = sidebar.querySelector<HTMLElement>(".hx-workspace__head")!;
    await expect(head).toContainElement(search);
    await expect(head.querySelector('[data-hx-pattern="pill-bar"]')).toBeVisible();
    const names = () => {
      const section = list.queryByRole("list", { name: t("friends-list-title") });
      return (section ? within(section).queryAllByRole("button") : [])
        .filter(button => button.hasAttribute("data-row-trigger"))
        .map(button => button.getAttribute("aria-label")
          || document.getElementById(button.getAttribute("aria-labelledby") ?? "")?.textContent || "");
    };
    await waitFor(() => expect(names().length).toBeGreaterThan(1));
    // the unread chat shows on the friend's row instead of a separate chats section.
    const friendsList = list.getByRole("list", { name: t("friends-list-title") });
    const rowOf = (name: string) => within(friendsList).getAllByRole("button", { name: new RegExp(`^${name}\\b`) })
      .find(button => button.hasAttribute("data-row-trigger"))!.closest<HTMLElement>('[role="listitem"], li')!;
    await waitFor(() => expect(rowOf("sluggo").querySelector(".hx-chat-inline__badge")).toBeVisible(), { timeout: 3000 });
    await expect(rowOf("sluggo").querySelector(".hx-chat-inline__badge")).toHaveTextContent("1");
    await expect(rowOf("rollo").querySelector(".hx-chat-inline__badge")).toBeNull();
    await expect(within(rowOf("sluggo")).getByText("yes! bring the crates")).toBeVisible();
    // apps are one more section of the same list, and offline is not a filter.
    const pills = within(head.querySelector<HTMLElement>('[data-hx-pattern="pill-bar"]')!);
    await expect(pills.getByRole("button", { name: t("directory-apps") })).toHaveAttribute("aria-pressed", "true");
    await expect(pills.queryByRole("button", { name: t("friends-list-offline") })).not.toBeInTheDocument();
    await expect(list.queryByRole("group", { name: t("directory-apps") })).not.toBeInTheDocument();
    // the list is the sidebar's one scroller, and the head stays in place while it scrolls.
    const sections = sidebar.querySelector<HTMLElement>('[data-hx-pattern="tab-bar"]')!;
    await expect(sections.scrollHeight).toBeLessThanOrEqual(sections.clientHeight);
    const scroller = sidebar.querySelector<HTMLElement>('[data-workspace-section="friends"] [data-list-viewport]')!;
    const searchTop = search.getBoundingClientRect().top;
    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
    await expect(search.getBoundingClientRect().top).toBe(searchTop);
    scroller.scrollTop = 0;
    // one query filters friends and groups together.
    await context.userEvent.type(search, "record");
    await waitFor(() => expect(names()).toEqual([expect.stringMatching(/^record club/), t("apps-open", { app: "record shelf" })]));
    const shelf = within(friendsList).getByRole("button", { name: t("apps-open", { app: "record shelf" }) });
    await expect(within(friendsList).queryByText(t("friends-detail-app-shared"))).not.toBeInTheDocument();
    await context.userEvent.click(shelf);
    await expect(pane.findAllByText("record shelf")).resolves.not.toHaveLength(0);
    await expect(shelf).toHaveAttribute("aria-current", "true");
    await context.userEvent.clear(search);
    await context.userEvent.type(search, "rollo");
    await waitFor(() => expect(names()).toContainEqual(expect.stringMatching(/^rollo\b/)));
    const rollo = within(list.getByRole("list", { name: t("friends-list-title") }))
      .getAllByRole("button", { name: /^rollo\b/i }).find(button => button.hasAttribute("data-row-trigger"))!;
    await context.userEvent.click(rollo);
    await expect(pane.findByRole("textbox", { name: t("chat-message") })).resolves.toBeVisible();
    await expect(rollo).toHaveAttribute("aria-current", "true");
    await context.userEvent.click(list.getByRole("button", { name: t("friends-add-actions") }));
    const menu = within(await within(document.body).findByRole("menu"));
    await expect(menu.getByRole("menuitem", { name: t("friends-add-title") })).toBeVisible();
    await context.userEvent.click(menu.getByRole("menuitem", { name: t("chat-conversations-new") }));
    // the item focuses the search after the menu closes, so focus does not return to the trigger.
    await waitFor(() => expect(search).toHaveFocus());
    await expect(search).toHaveValue("");
    // a long detail may scroll; it must not scroll sideways or past its own content.
    const fits = () => {
      expect(outlet.scrollWidth).toBeLessThanOrEqual(outlet.clientWidth);
      const detail = outlet.querySelector<HTMLElement>(".hx-workspace__detail");
      expect(outlet.scrollHeight).toBeLessThanOrEqual(Math.max(outlet.clientHeight, Math.ceil(detail?.getBoundingClientRect().height ?? 0)) + 1);
    };
    // the footer avatar opens the profile and the status line its editor, with the settings list beside them.
    await context.userEvent.click(canvas.getByRole("button", { name: t("profile-view-title") }));
    await expect(pane.findByRole("button", { name: t("profile-status-edit") })).resolves.toBeVisible();
    await expect(list.getByRole("searchbox", { name: t("settings-hub-search") })).toBeVisible();
    const settings = canvas.getByRole("button", { name: t("settings-title") });
    await expect(settings).toHaveAttribute("aria-pressed", "true");
    await expect(getComputedStyle(settings).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    fits();
    // on a wide pane the detail is a centered column with equal gutters.
    frame.style.inlineSize = "1400px";
    await waitFor(() => {
      const box = outlet.getBoundingClientRect();
      const column = outlet.querySelector<HTMLElement>(".hx-profile-tab")!.getBoundingClientRect();
      expect(column.width).toBeGreaterThan(600);
      expect(Math.abs((column.left - box.left) - (box.right - column.right))).toBeLessThan(2);
    });
    fits();
    frame.style.inlineSize = "800px";
    await context.userEvent.click(canvas.getByRole("button", { name: new RegExp(`^${t("profile-status-edit")}: `) }));
    await expect(pane.findByRole("textbox", { name: t("profile-status-text") })).resolves.toHaveFocus();
    await context.userEvent.click(list.getByRole("button", { name: new RegExp(`^${t("settings-hub-backup")}`) }));
    await expect(pane.findByText(t("backup-state-no-hub"))).resolves.toBeVisible();
    fits();
    // notifications take the pane without leaving the settings list.
    await context.userEvent.click(canvas.getByRole("button", { name: t("panel-inbox") }));
    await expect(pane.findByText(t("groups-owner", { name: "rollo" }))).resolves.toBeVisible();
    await expect(list.getByRole("searchbox", { name: t("settings-hub-search") })).toBeVisible();
    await expect(pane.queryByRole("heading", { name: t("requests-list-title") })).not.toBeInTheDocument();
    fits();
    // mark all read clears the whole badge, not only shares; waiting items keep their actions.
    const inboxCount = () => canvas.getByRole("button", { name: t("panel-inbox") })
      .closest('[data-hxp="badge-count"]')?.querySelector("[data-count]") ?? null;
    await expect(inboxCount()).not.toBeNull();
    await context.userEvent.click(pane.getByRole("button", { name: t("inbox-mark-all-read") }));
    await waitFor(() => expect(inboxCount()).toBeNull());
    await expect(document.activeElement).toHaveAttribute("type", "search");
    await expect(pane.queryByRole("button", { name: t("inbox-mark-all-read") })).not.toBeInTheDocument();
    await expect(pane.getByRole("button", { name: t("groups-invitation-accept") })).toBeVisible();
    await context.userEvent.keyboard("{Escape}");
    await expect(pane.findByText(t("backup-state-no-hub"))).resolves.toBeVisible();
    await context.userEvent.click(settings);
    await expect(list.getByRole("searchbox", { name: t("directory-search") })).toBeVisible();
    await expect(settings).toHaveAttribute("aria-pressed", "false");
}
