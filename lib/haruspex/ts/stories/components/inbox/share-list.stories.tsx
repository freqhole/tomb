import { ShareList, UiI18nProvider, useT, type ShareListProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";
import { shareItems } from "./fixtures";

const meta = {
  title: "Components/Inbox/Share list",
  component: ShareList,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F7", previewOnly: true, needs: ["inbox.dismiss", "inbox.shareApp", "inbox.readState", "inbox.shareReceivedAt"] } },
  args: { shares: shareItems, onAction: fn(), undoMs: 400 },
  render: args => {
    const t = useT();
    return (
      <main>
        <UiI18nProvider translate={t} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}>
          <ShareList {...args} />
        </UiI18nProvider>
      </main>
    );
  },
} satisfies Meta<ShareListProps>;

export default meta;
type Story = StoryObj<typeof meta>;

const titles = (canvas: { getAllByRole(role: string): HTMLElement[] }) =>
  canvas.getAllByRole("listitem").map(item => item.querySelector(".hx-share-row__title")?.textContent);

export const SearchFilterDismiss: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(titles(canvas)).toHaveLength(4);
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`^${t("inbox-share-unread")}`) }));
    await waitFor(() => expect(titles(canvas)).toEqual(["a mix from sluggo", "listening notes"]));
    await userEvent.click(canvas.getByRole("button", { name: /^canvas/ }));
    await waitFor(() => expect(titles(canvas)).toEqual(["tape swap poster"]));
    await userEvent.click(canvas.getByRole("button", { name: /^canvas/ }));
    await userEvent.type(canvas.getByRole("searchbox"), "notes");
    await waitFor(() => expect(titles(canvas)).toEqual(["listening notes"]));
    const row = canvas.getByRole("button", { name: /^open .*listening notes/ });
    await userEvent.click(row);
    await expect(args.onAction).toHaveBeenCalledWith("notes", "open", 3);
    const dismiss = async () => {
      await userEvent.pointer({ keys: "[MouseRight]", target: canvas.getByRole("button", { name: /^open .*listening notes/ }) });
      await userEvent.click(await within(document.body).findByRole("menuitem", { name: t("inbox-action-dismiss") }));
    };
    await dismiss();
    await expect(canvas.getByRole("status")).toHaveTextContent(/listening notes.*dismissed/);
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-share-undo") }));
    await waitFor(() => expect(titles(canvas)).toEqual(["listening notes"]));
    await dismiss();
    await waitFor(() => expect(args.onAction).toHaveBeenCalledWith("notes", "dismiss", 3));
    await expect(canvas.getByText(t("inbox-share-no-match"))).toBeVisible();
  },
};

export const Empty: Story = {
  args: { shares: [] },
  play: async ({ canvasElement, globals }) => {
    await expect(within(canvasElement).getByText(storyTranslator(globals.locale)("inbox-empty-shares"))).toBeVisible();
  },
};
