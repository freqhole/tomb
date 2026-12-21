import { FriendDetail } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { panelFriends, panelGroups, people } from "../../_data/cast";
import { translateFriendDetail } from "./fixtures";

const sluggo = panelFriends.sluggo;
const fritzi = panelFriends.fritzi;

const meta = {
  title: "Components/Friends/Friend detail",
  component: FriendDetail,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the details page for one friend: alias, peer id, group, when they were added and a two-step remove. every edit is reported to the host; nothing is saved here." } },
    haruspex: { flow: "F4", previewOnly: true, needs: ["peer.friendManagement", "peer.friendGroups"] },
  },
  args: {
    person: people.rollo,
    presence: panelFriends.rollo.presence,
    shortId: panelFriends.rollo.shortId,
    fullId: panelFriends.rollo.peerId,
    groups: panelGroups,
    addedLabel: panelFriends.rollo.addedLabel,
    addedAt: panelFriends.rollo.addedAt,
    removeStep: "idle",
    translate: translateFriendDetail,
    onBack: fn(),
    onAliasEdit: fn(),
    onAliasDraftChange: fn(),
    onAliasSave: fn(),
    onAliasCancel: fn(),
    onCopyId: fn(),
    onGroupSelect: fn(),
    onGroupCreate: fn(),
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
          onGroupSelect={id => { args.onGroupSelect(id); updateArgs({ groupId: id }); }}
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
  parameters: { docs: { description: { story: "a nearby friend with no alias and no group." } } },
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
    groupId: fritzi.group,
    addedLabel: fritzi.addedLabel,
    addedAt: fritzi.addedAt,
  },
  parameters: { docs: { description: { story: "the alias is being edited inline; save and cancel report back to the host." } } },
};
export const Copied: Story = {
  args: { copied: true },
  parameters: { docs: { description: { story: "after copying, a status message confirms the full peer id was copied." } } },
};
export const InGroup: Story = {
  args: {
    person: people.sluggo,
    presence: sluggo.presence,
    shortId: sluggo.shortId,
    fullId: sluggo.peerId,
    groupId: sluggo.group,
    addedLabel: sluggo.addedLabel,
    addedAt: sluggo.addedAt,
  },
  parameters: { docs: { description: { story: "a friend in the neighbors group; that chip is pressed." } } },
};
export const ConfirmingRemove: Story = {
  args: { removeStep: "confirming" },
  parameters: { docs: { description: { story: "the first remove press asks for confirmation inline." } } },
};
export const Removing: Story = {
  args: { removeStep: "removing" },
  parameters: { docs: { description: { story: "while removal is in progress the confirm button is disabled." } } },
};
