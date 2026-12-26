import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { nancyAvatar } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { closeSocialScenarioWorld } from "../friends/scenario-world";
import { WelcomePanel } from "./welcome-panel";
import { createWelcomeDemoWorld } from "./welcome-world";

const meta = {
  title: "Welcome",
  parameters: {
    haruspex: { flow: "welcome", needs: [], compactDocs: true },
    docs: { description: { story: "explore nancy's sample identity. all data and simulated interactions stay in memory." } },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopWorkspace: Story = {
  render: () => <WelcomePanel />,
  play: async context => {
    const canvas = within(context.canvasElement);
    const t = storyTranslator(context.globals.locale);
    context.canvasElement.querySelector<HTMLElement>(".sb-welcome")!.style.inlineSize = "800px";
    const pane = within(await waitFor(() => {
      const element = context.canvasElement.querySelector<HTMLElement>(".hx-workspace__pane:not([hidden])");
      if (!element) throw new Error("wide workspace is missing");
      return element;
    }));
    const sidebar = await canvas.findByRole("region", { name: /nancy.*social panel/i });
    const list = within(sidebar);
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
    await expect(search).toHaveFocus();
    await expect(search).toHaveValue("");
    const fits = () => {
      expect(outlet.scrollWidth).toBeLessThanOrEqual(outlet.clientWidth);
      expect(outlet.scrollHeight).toBeLessThanOrEqual(outlet.clientHeight);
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
    const frame = context.canvasElement.querySelector<HTMLElement>(".sb-welcome")!;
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
  },
};

export const LocalProfile: Story = {
  tags: ["!dev"],
  render: () => <WelcomePanel />,
  play: async context => {
    const canvas = within(context.canvasElement);
    const t = storyTranslator(context.globals.locale);
    const demo = context.canvasElement.querySelector<HTMLElement>(".sb-welcome")!;
    demo.style.inlineSize = "min(100%, 42rem)";
    const trigger = await canvas.findByRole("button", { name: /nancy.*panel/i }, { timeout: 30000 });
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
    const avatar = trigger.querySelector<HTMLImageElement>(".hx-panel-toolbar__avatar img");
    await expect(avatar).toHaveAttribute("src", nancyAvatar);
    await waitFor(() => expect(avatar?.naturalWidth).toBeGreaterThan(0));
    const badge = trigger.querySelector("[data-count]");
    await expect(badge).not.toBeVisible();
    await context.userEvent.click(trigger);
    await expect(badge).toBeVisible();
    if (!avatar || !badge) throw new Error("expected the avatar and notification badge");
    const avatarBounds = avatar.getBoundingClientRect();
    const badgeBounds = badge.getBoundingClientRect();
    await expect(avatarBounds.right - badgeBounds.left).toBeLessThanOrEqual(avatarBounds.width / 4);
    await expect(badgeBounds.right).toBeLessThanOrEqual(trigger.getBoundingClientRect().right);
    const panel = within(canvas.getByRole("region", { name: /nancy.*social panel/i }));
    await expect(trigger).toHaveAccessibleName(/notifications/);
    const social = within(panel.getByRole("tabpanel", { name: /^friends/ }));
    const offline = await social.findByRole("button", { // the section header, not the filter pill of the same name.
      name: name => name.startsWith(storyTranslator(context.globals.locale)("friends-list-offline")) &&
        name !== storyTranslator(context.globals.locale)("friends-list-offline") }, { timeout: 5000 });
    if (offline.getAttribute("aria-expanded") === "false") await context.userEvent.click(offline);
    const listed = Array.from(social.getByRole("list", { name: storyTranslator(context.globals.locale)("friends-list-title") })
      .querySelectorAll<HTMLElement>('[role="listitem"]'));
    const offlineAt = listed.findIndex(item => item.querySelector("[data-accordion-title]")?.textContent ===
      storyTranslator(context.globals.locale)("friends-list-offline"));
    const offlineNames = listed.slice(offlineAt + 1).map(item => item.querySelector(".hx-people-row__name")?.textContent?.trim());
    await expect(offlineNames).toEqual(expect.arrayContaining(["agnes", expect.stringMatching(/^oona/)]));
    for (const name of ["sluggo", "fritzi", "rollo", "butch", "irma", "oona", "phil", "agnes"]) {
      await expect(social.getByText(new RegExp(`^${name}\\b`, "i"))).toBeVisible();
    }
    const lastFriend = social.getByText(/^phil\b/i);
    lastFriend.scrollIntoView({ block: "center" });
    await waitFor(() => {
      const { x, y, width, height } = lastFriend.getBoundingClientRect();
      const row = lastFriend.closest('[role="listitem"]');
      expect(row?.contains(lastFriend.ownerDocument.elementFromPoint(x + width / 2, y + height / 2))).toBe(true);
    });
    const sluggo = social.getAllByRole("button", { name: /^sluggo\b/i }).find(button => button.hasAttribute("data-row-trigger"));
    if (!sluggo) throw new Error("expected sluggo's row");
    await context.userEvent.click(sluggo);
    // apps on a profile are rows; the one you both use comes first and opens its detail.
    const apps = await social.findByRole("list", { name: t("friends-detail-apps") });
    const rows = Array.from(apps.querySelectorAll<HTMLElement>("[data-app]"));
    await expect(rows[0]).toHaveAttribute("data-app", "freqhole");
    await expect(rows[0]?.querySelector("img")).not.toBeNull();
    await expect(rows[0]).toHaveTextContent(t("friends-detail-app-shared"));
    await expect(apps).toHaveTextContent(/record shelf/);
    await expect(apps).toHaveTextContent(/playlistz/);
    await context.userEvent.click(within(rows[0]).getByRole("button"));
    await expect(await social.findByRole("region", { name: new RegExp(t("apps-requests")) })).toBeVisible();
    await context.userEvent.click(social.getByRole("button", { name: t("apps-back") }));
    await expect(await social.findByRole("list", { name: t("friends-detail-apps") })).toBeVisible();
    await context.userEvent.click(social.getByRole("button", { name: t("friends-list-title") }));
    await context.userEvent.click(social.getByRole("button", { name: t("friends-add-actions") }));
    const menu = within(context.canvasElement.ownerDocument.body).getByRole("menu");
    const layer = menu.closest("[data-hx-floating-layer]")!;
    const flyout = trigger.closest(".hx-social-panel-root")!.querySelector(":scope > [id]")!;
    await expect(Number(getComputedStyle(layer).zIndex)).toBeGreaterThan(Number(getComputedStyle(flyout).zIndex));
    await context.userEvent.keyboard("{Escape}");
    // friend rows: chips sit on their own line and skip the section the row is already listed under.
    let section = "";
    let checkedChips = 0;
    for (const item of Array.from(social.getByRole("list", { name: t("friends-list-title") }).querySelectorAll<HTMLElement>('[role="listitem"]'))) {
      const title = item.querySelector("[data-accordion-title]")?.textContent;
      if (title) { section = title; continue; }
      const chips = Array.from(item.querySelectorAll(".hx-friend-row__chip"), chip => chip.textContent);
      if (!chips.length) continue;
      await expect(item.querySelector("[data-row-detail] .hx-friend-row__chips")).not.toBeNull();
      await expect(chips).not.toContain(section);
      checkedChips += 1;
    }
    await expect(checkedChips).toBeGreaterThan(0);
    // each sample status says how long it lasts, not a countdown.
    for (const [name, span] of [["rollo", "profile-status-for-hour"], ["irma", "profile-status-for-today"], ["fritzi", "profile-status-for-week"]] as const) {
      const row = social.getAllByRole("button", { name: new RegExp(`^${name}\\b`, "i") }).find(button => button.hasAttribute("data-row-trigger"));
      if (!row) throw new Error(`expected ${name}'s row`);
      await context.userEvent.click(row);
      await waitFor(() => expect(context.canvasElement.querySelector(".hx-person-about__clears")).toHaveTextContent(t(span)));
      await context.userEvent.click(social.getByRole("button", { name: t("friends-list-title") }));
    }
    const rollo = social.getAllByRole("button", { name: /^rollo\b/i }).find(button => button.hasAttribute("data-row-trigger"));
    if (!rollo) throw new Error("expected rollo's row");
    await context.userEvent.click(rollo);
    await context.userEvent.click(social.getByRole("button", { name: t("friends-menu-start-conversation") }));
    await expect(panel.getByRole("tab", { name: /^chats/ })).toHaveAttribute("aria-selected", "true");
    await expect(await panel.findByRole("region", { name: "rollo" })).toBeVisible();
    await context.userEvent.click(panel.getByRole("button", { name: storyTranslator(context.globals.locale)("chat-conversations-back") }));
    const chatSearch = panel.getByRole("searchbox", { name: t("chat-conversations-search") });
    const searchBounds = chatSearch.getBoundingClientRect();
    await context.userEvent.click(panel.getByRole("button", { name: t("chat-conversations-new") }));
    const friendSearch = panel.getByRole("searchbox", { name: t("friends-list-search") });
    await expect(friendSearch).toBe(chatSearch);
    await expect(friendSearch).toHaveFocus();
    await expect(friendSearch.getBoundingClientRect().top).toBe(searchBounds.top);
    await expect(friendSearch.getBoundingClientRect().left).toBe(searchBounds.left);
    await expect(panel.queryByRole("heading", { name: t("chat-conversations-start") })).not.toBeInTheDocument();
    await expect(panel.queryByRole("button", { name: "record club" })).not.toBeInTheDocument();
    await expect(panel.queryByRole("group", { name: t("friends-list-filters") })).not.toBeInTheDocument();
    await context.userEvent.type(friendSearch, "zzzz");
    await expect(panel.getByText(t("friends-list-no-match"))).toBeVisible();
    await context.userEvent.keyboard("{Escape}");
    await expect(panel.getByRole("button", { name: t("chat-conversations-new") })).toHaveFocus();
    await context.userEvent.click(panel.getByRole("button", { name: t("chat-conversations-new") }));
    await context.userEvent.type(panel.getByRole("searchbox", { name: t("friends-list-search") }), "slug");
    await context.userEvent.click(panel.getAllByRole("button", { name: /^sluggo\b/i }).find(button => button.hasAttribute("data-row-trigger"))!);
    await expect(await panel.findByRole("region", { name: "sluggo" })).toBeVisible();
    await context.userEvent.click(panel.getByRole("button", { name: t("chat-conversations-back") }));
    await expect(social.queryByRole("radio", { name: t("friends-view-groups") })).not.toBeInTheDocument();
    await context.userEvent.click(panel.getByRole("tab", { name: "settings" }));
    await context.userEvent.click(panel.getByRole("button", { name: /^profile/ }));
    await expect(panel.getByRole("region", { name: "profile" }).querySelector(".hx-person__avatar img")).toHaveAttribute("src", nancyAvatar);
    await expect(panel.queryByRole("tab", { name: t("friends-view-groups") })).not.toBeInTheDocument();
    await context.userEvent.click(panel.getByRole("tab", { name: /^notifications/ }));
    const inbox = within(panel.getByRole("tabpanel", { name: /^notifications/ }));
    await expect(inbox.getByText(t("groups-owner", { name: "rollo" }))).toBeVisible();
    await expect(inbox.getByRole("button", { name: t("groups-invitation-accept") })).toBeVisible();
    await context.userEvent.click(panel.getByRole("tab", { name: /^friends/ }));
    const groups = within(panel.getByRole("tabpanel", { name: /^friends/ }));
    await expect(groups.queryByRole("button", { name: t("groups-invitation-accept") })).not.toBeInTheDocument();
    const people = within(groups.getByRole("list", { name: t("friends-list-title") }));
    await expect(people.getByRole("button", { name: "record club" })).toBeVisible();
    await expect(people.getByRole("button", { name: "neighbors" })).toBeVisible();
    await context.userEvent.click(people.getByRole("button", { name: "record club" }));
    const detail = within(groups.getByRole("region", { name: t("groups-detail") }));
    await expect(detail.getByRole("button", { name: t("chat-group-start-unavailable") })).toBeDisabled();
    await expect(detail.getByText("fritzi")).toBeVisible();
    await expect(detail.getByText("irma")).toBeVisible();
    // a member opens their friend detail, and back returns to the friends list.
    await context.userEvent.click(detail.getByRole("button", { name: t("friends-open-details-for", { name: "irma" }) }));
    await expect(await groups.findByRole("region", { name: "irma" })).toBeVisible();
    await context.userEvent.click(groups.getByRole("region", { name: "irma" }).querySelector<HTMLElement>("[data-back]")!);
    await expect(await groups.findByRole("list", { name: t("friends-list-title") })).toBeVisible();
    await context.userEvent.click(panel.getByRole("tab", { name: /^chats/ }));
    const search = panel.getByRole("searchbox", { name: t("chat-conversations-search") });
    await expect(search).toHaveAttribute("placeholder", t("chat-conversations-search"));
    await expect(panel.queryByRole("button", { name: t("list-search-clear") })).not.toBeInTheDocument();
    await context.userEvent.type(search, "sluggo");
    const clear = panel.getByRole("button", { name: t("list-search-clear") });
    await expect(getComputedStyle(clear).borderTopColor).toBe("rgba(0, 0, 0, 0)");
    await context.userEvent.click(clear);
    await expect(panel.queryByRole("button", { name: t("list-search-clear") })).not.toBeInTheDocument();
    const conversationRow = (view: typeof panel, name: RegExp) =>
      within(view.getByRole("tabpanel", { name: /^chats/ })).getAllByRole("button", { name })
        .find(button => button.hasAttribute("data-row-trigger"))!;
    await context.userEvent.click(conversationRow(panel, /sluggo/));
    const message = panel.getByRole("textbox", { name: t("chat-message") });
    const seal = panel.getByRole("button", { name: t("chat-seal-ready") });
    await context.userEvent.hover(seal);
    await expect(await panel.findByRole("tooltip")).toHaveTextContent(t("chat-seal-ready"));
    await context.userEvent.unhover(seal);
    await context.userEvent.type(message, "see you at the swap{Enter}");
    const sentMessage = { selector: ".hx-chat-messages__text" };
    const sent = await panel.findByText("see you at the swap", sentMessage);
    await expect(sent).toBeVisible();
    await waitFor(() => expect(sent.closest("[data-message-id]")?.querySelector('[data-status="delivered"]')).not.toBeNull());
    await context.userEvent.click(trigger);
    await context.userEvent.click(trigger);
    const reopened = within(canvas.getByRole("region", { name: /nancy.*social panel/i }));
    await expect(await reopened.findByText("see you at the swap", sentMessage)).toBeVisible();
    await expect(reopened.getByRole("tab", { name: /^chats/ })).toHaveAttribute("aria-selected", "true");
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("chat-conversations-back") }));
    await context.userEvent.click(reopened.getByRole("tab", { name: "settings" }));
    await context.userEvent.click(reopened.getByRole("button", { name: new RegExp(`^${t("settings-hub-backup")}`) }));
    await expect(await reopened.findByText(t("backup-state-no-hub"))).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: t("settings-hub-back") }));
    await context.userEvent.click(reopened.getByRole("button", { name: t("devices-my-devices") }));
    await expect(reopened.getByText("laptop")).toBeVisible();
    await expect(reopened.getByText("phone")).toBeVisible();
    await expect(reopened.getByText("tablet")).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: /open .*phone/i }));
    await expect(reopened.getByRole("button", { name: /remove .*phone/i })).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("devices-back") }));
    await context.userEvent.click(reopened.getByRole("button", { name: t("settings-hub-back") }));
    await context.userEvent.click(reopened.getByRole("button", { name: t("consent-connected-apps") }));
    await expect(reopened.getByText("freqhole")).toBeVisible();
    await expect(reopened.getByText("skein")).toBeVisible();
    await expect(reopened.getByText(storyTranslator(context.globals.locale)("consent-reads-chip", { scopes: "profile, friends" }))).toBeVisible();
    await context.userEvent.click(reopened.getByRole("button", { name: /open .*skein/i }));
    await context.userEvent.click(reopened.getByRole("button", { name: /revoke .*skein/i }));
    await expect(reopened.queryByText("skein")).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("button", { name: t("settings-hub-back") }));
    await expect(reopened.queryByRole("button", { name: t("inbox-shares") })).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("tab", { name: /^notifications/ }));
    await expect(reopened.queryByRole("heading", { name: t("requests-list-incoming") })).not.toBeInTheDocument();
    const inboxPanel = reopened.getByRole("tabpanel", { name: /^notifications/ });
    const inboxViewport = inboxPanel.querySelector<HTMLElement>(".hx-list__viewport");
    if (!inboxViewport) throw new Error("inbox list viewport is missing");
    inboxViewport.scrollTop = inboxViewport.scrollHeight;
    await waitFor(() => {
      const lastItem = Array.from(inboxPanel.querySelectorAll<HTMLElement>('[role="listitem"]')).at(-1);
      if (!lastItem) throw new Error("inbox has no rows");
      lastItem.scrollIntoView({ block: "nearest" });
      const { x, y, width, height } = lastItem.getBoundingClientRect();
      expect(lastItem.contains(lastItem.ownerDocument.elementFromPoint(x + width / 2, y + height - 2))).toBe(true);
    });
    await context.userEvent.click(within(reopened.getByRole("group", { name: t("requests-list-filter") }))
      .getByRole("button", { name: new RegExp(`^${t("inbox-shares")}`) }));
    await expect(reopened.getByText("a mix from sluggo")).toBeVisible();
    await expect(reopened.getByText("an invitation from another app")).toBeVisible();
    const unknown = reopened.getByText("an invitation from another app").closest<HTMLElement>('[role="listitem"]');
    if (!unknown) throw new Error("unknown sample share is missing");
    await expect(within(unknown).queryByRole("button", { name: /^open/ })).not.toBeInTheDocument();
    await context.userEvent.pointer({ keys: "[MouseRight]", target: within(unknown).getByRole("button", { name: "an invitation from another app" }) });
    await context.userEvent.click(await within(document.body).findByRole("menuitem", { name: t("inbox-action-dismiss") }));
    await expect(reopened.queryByText("an invitation from another app", { selector: ".hx-share-row__title" })).not.toBeInTheDocument();
    await context.userEvent.click(reopened.getByRole("button", { name: storyTranslator(context.globals.locale)("inbox-share-undo") }));
    await expect(reopened.getByText("an invitation from another app")).toBeVisible();

    const first = await createWelcomeDemoWorld();
    try {
      expect((await first.peers.nancy.snapshot()).groups.invites.some(item => item.group.owner.name === "rollo")).toBe(true);
      expect((await first.peers.nancy.profile.update({ name: "changed sample" })).ok).toBe(true);
      const second = await createWelcomeDemoWorld();
      try {
        expect((await second.peers.nancy.snapshot()).self.name).toBe("nancy");
        expect((await second.peers.butch.snapshot()).blocked.some(person => person.id === second.peers.nancy.key)).toBe(true);
      } finally {
        await closeSocialScenarioWorld(second);
      }
    } finally {
      await closeSocialScenarioWorld(first);
    }
  },
};
