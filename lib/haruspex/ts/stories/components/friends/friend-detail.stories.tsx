import { FriendDetail } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn, userEvent, within } from "storybook/test";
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
    haruspex: { flow: "F4", previewOnly: true, needs: ["peer.friendManagement", "peer.friendTags"] },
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
  parameters: { docs: { description: { story: "a friend with two tags; each chip can be removed, the add menu offers the remaining tags and \"+ new\" opens an inline field." } } },
};
export const NewTag: Story = {
  args: Tagged.args,
  parameters: { docs: { description: { story: "typing a new tag name inline; the name is trimmed and capped at 32 characters." } } },
  play: async ({ canvasElement, globals }) => {
    const name = storyTranslator(globals.locale)("friends-detail-new-tag");
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name }));
    await userEvent.type(canvas.getByRole("textbox", { name }), "swap meet");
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
