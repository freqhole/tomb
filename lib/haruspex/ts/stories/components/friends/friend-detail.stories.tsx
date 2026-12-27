import { FriendDetail } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { freqholeIcon } from "../../_data/apps/sample-apps";
import { panelFriends, people } from "../../_data/cast";
import { tagArgs } from "./fixtures";

const sluggo = panelFriends.sluggo;
const fritzi = panelFriends.fritzi;

const meta = {
  title: "Components/Friends/Friend detail",
  component: FriendDetail,
  tags: ["autodocs"],
  parameters: {
    castFrame: "person",
    docs: { description: { component: "the details page for one friend: alias, peer id, tags, when they were added and a two-step remove. tags are the person's own private labels; a friend can have many. every edit is reported to the host; nothing is saved here." } },
    haruspex: { flow: "F4" },
  },
  args: {
    person: people.rollo,
    presence: panelFriends.rollo.presence,
    shortId: panelFriends.rollo.shortId,
    fullId: panelFriends.rollo.peerId,
    ...tagArgs(),
    addedLabel: panelFriends.rollo.addedLabel,
    addedAt: panelFriends.rollo.addedAt,
    removeStep: "idle",
    onBack: fn(),
    onAliasEdit: fn(),
    onAliasDraftChange: fn(),
    onAliasSave: fn(),
    onAliasCancel: fn(),
    onCopyId: fn(),
    onAddTag: fn(),
    onRemoveTag: fn(),
    onCreateTag: fn(),
    onRemove: fn(),
    onRemoveConfirm: fn(),
    onRemoveCancel: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <div style={{ "max-inline-size": "28rem" }}>
        <FriendDetail
          {...args}
          onAliasEdit={() => { args.onAliasEdit(); updateArgs({ aliasEditing: true, aliasDraft: args.alias ?? "" }); }}
          onAliasDraftChange={value => { args.onAliasDraftChange(value); updateArgs({ aliasDraft: value }); }}
          onAliasSave={() => { args.onAliasSave(); updateArgs({ aliasEditing: false, alias: args.aliasDraft || undefined }); }}
          onAliasCancel={() => { args.onAliasCancel(); updateArgs({ aliasEditing: false }); }}
          onCopyId={id => { args.onCopyId(id); updateArgs({ copied: true }); }}
          onAddTag={tag => { args.onAddTag(tag); updateArgs(tagArgs([...args.tags, tag])); }}
          onRemoveTag={tag => { args.onRemoveTag(tag); updateArgs(tagArgs(args.tags.filter(item => item !== tag))); }}
          onCreateTag={tag => { args.onCreateTag(tag); updateArgs({ tags: [...args.tags, tag] }); }}
          onRemove={() => { args.onRemove(); updateArgs({ removeStep: "confirming" }); }}
          onRemoveConfirm={() => { args.onRemoveConfirm(); updateArgs({ removeStep: "removing" }); }}
          onRemoveCancel={() => { args.onRemoveCancel(); updateArgs({ removeStep: "idle" }); }}
        />
      </div>
    );
  },
} satisfies Meta<typeof FriendDetail>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "a nearby friend with no alias and no tags." } } },
};
export const StatusAndBio: Story = {
  args: {
    person: {
      ...people.rollo,
      bio: "fixes bikes on the stoop and lends out the pump.",
      status: { emoji: "\u{1f6b2}", text: "out riding", clearAt: Date.now() + 3_600_000 },
    },
  },
  parameters: { docs: { description: { story: "the status, with when it clears, and the bio both show in full under the name; neither shows when unset." } } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/out riding/)).toBeVisible();
    await expect(canvas.getByText("fixes bikes on the stoop and lends out the pump.")).toBeVisible();
    await expect(canvasElement.querySelector(".hx-person-about__clears")).toBeVisible();
  },
};
export const EditingAlias: Story = {
  args: {
    person: people.fritzi,
    presence: fritzi.presence,
    alias: fritzi.alias,
    aliasEditing: true,
    aliasDraft: fritzi.alias,
    shortId: fritzi.shortId,
    fullId: fritzi.peerId,
    ...tagArgs(fritzi.tags),
    addedLabel: fritzi.addedLabel,
    addedAt: fritzi.addedAt,
  },
  parameters: { docs: { description: { story: "the alias is being edited inline; save and cancel report back to the host." } } },
};
export const Copied: Story = {
  args: { copied: true },
  parameters: { docs: { description: { story: "after copying, a status message confirms the full peer id was copied." } } },
};
export const Tagged: Story = {
  args: {
    person: people.sluggo,
    presence: sluggo.presence,
    shortId: sluggo.shortId,
    fullId: sluggo.peerId,
    ...tagArgs(sluggo.tags),
    addedLabel: sluggo.addedLabel,
    addedAt: sluggo.addedAt,
  },
  parameters: { docs: { description: { story: "a friend with two tags; each chip can be removed, \"+ tag\" opens a field that suggests the remaining tags as you type; the chevron shows them all, and a name that matches none is offered as a new tag." } } },
};
export const NewTag: Story = {
  args: Tagged.args,
  parameters: { docs: { description: { story: "\"+ tag\" opens the tag picker: the chevron lists every remaining tag, typing filters them, and a name that matches none becomes a new tag (trimmed and capped at 32 characters)." } } },
  play: async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole("button", { name: t("friends-detail-add-tag") }));
    const field = canvas.getByRole("combobox", { name: t("friends-detail-add-tag") });
    await waitFor(() => expect(field).toHaveFocus());
    await expect(await body.findByRole("option", { name: "hub nodes" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body.queryByRole("option", { name: "hub nodes" })).toBeNull());
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`${t("combobox-show-all")}$`) }));
    await expect(await body.findByRole("option", { name: "hub nodes" })).toBeVisible();
    await userEvent.type(field, "porch");
    await expect(await body.findByRole("option", { name: t("friends-detail-create-tag", { tag: "porch" }) })).toBeVisible();
    await expect(body.queryByRole("option", { name: "hub nodes" })).toBeNull();
    await userEvent.keyboard("{Enter}");
    await expect(args.onCreateTag).toHaveBeenCalledWith("porch");
    await waitFor(() => expect(canvas.getByRole("button", { name: t("friends-detail-add-tag") })).toHaveFocus());
  },
};
export const Apps: Story = {
  args: { ...Tagged.args, apps: [{ app: "record shelf" }, { app: "freqhole", icon: freqholeIcon, shared: true }] },
  parameters: { docs: { description: { story: "the apps a friend shows on their profile; ones you also use come first." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const list = within(canvasElement).getByRole("list", { name: t("friends-detail-apps") });
    const rows = list.querySelectorAll("[data-app]");
    await expect(rows[0]).toHaveAttribute("data-app", "freqhole");
    await expect(rows[0]?.querySelector("img")).not.toBeNull();
    await expect(rows[0]).toHaveTextContent(t("friends-detail-app-shared"));
    await expect(rows[rows.length - 1]).toHaveTextContent("record shelf");
  },
};
export const ConfirmingRemove: Story = {
  args: { removeStep: "confirming" },
  parameters: { docs: { description: { story: "the first remove press asks for confirmation inline." } } },
};
export const Removing: Story = {
  args: { removeStep: "removing" },
  parameters: { docs: { description: { story: "while removal is in progress the confirm button is disabled." } } },
};
export const PendingQueued: Story = {
  args: { pending: { delivery: "queued", onResend: fn() } },
  parameters: { docs: { description: { story: "a request you sent that has not reached the friend or a relay yet. resend hands it back to the outbox for another try; the friend controls show once they accept." } } },
  play: async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(t("friends-pending-queued"))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: t("friends-detail-add-tag") })).toBeNull();
    await expect(canvas.queryByRole("button", { name: t("friends-detail-remove") })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: t("friends-pending-resend") }));
    await expect(args.pending?.onResend).toHaveBeenCalled();
  },
};
export const PendingResending: Story = {
  args: { pending: { delivery: "queued", onResend: fn(), resending: true } },
  parameters: { docs: { description: { story: "while the resend is handed to the outbox the button is disabled." } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await expect(within(canvasElement).getByRole("button", { name: t("friends-pending-resending") })).toBeDisabled();
  },
};
const pendingStory = (delivery: "sent" | "held" | "waiting", story: string): Story => ({
  args: { pending: { delivery } },
  parameters: { docs: { description: { story } } },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(t(`friends-pending-${delivery}`))).toBeVisible();
    await expect(canvas.queryByRole("button", { name: t("friends-pending-resend") })).toBeNull();
  },
});
export const PendingSent = pendingStory("sent", "the request is on its way; nothing to do but wait.");
export const PendingHeld = pendingStory("held", "a relay holds the request until the friend comes online.");
export const PendingWaiting = pendingStory("waiting", "the friend has the request. a decline or ignore is never shown, so it stays waiting.");
export const PendingCancel: Story = {
  args: { pending: { delivery: "held" }, removeStep: "confirming" },
  parameters: { docs: { description: { story: "cancelling a sent request asks for confirmation inline, the same as removing a friend. a queued copy never leaves; a later accept is dropped." } } },
  play: async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const confirm = within(canvasElement).getByRole("group", { name: t("friends-pending-remove-confirm-title") });
    await expect(confirm).toHaveTextContent(t("friends-pending-remove-confirm-detail"));
    await userEvent.click(within(confirm).getByRole("button", { name: t("friends-pending-remove-confirm") }));
    await expect(args.onRemoveConfirm).toHaveBeenCalled();
  },
};
