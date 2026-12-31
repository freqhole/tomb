import { FriendDetail } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import type { ComponentProps } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { freqholeIcon } from "../../_data/apps/sample-apps";
import { panelFriends, people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { inState, statesStory } from "../../_support/states";
import { tagArgs } from "./fixtures";

type DetailArgs = ComponentProps<typeof FriendDetail>;

const sluggo = panelFriends.sluggo;
const fritzi = panelFriends.fritzi;
const tagged = {
  person: people.sluggo,
  presence: sluggo.presence,
  fullId: sluggo.peerId,
  ...tagArgs(sluggo.tags),
  addedLabel: sluggo.addedLabel,
  addedAt: sluggo.addedAt,
};
const resend = fn();

// every state the page can be in; the states story stacks them all (so axe checks each one) or shows the one picked.
const states = {
  friend: { caption: "a nearby friend with no alias and no tags.", args: {} },
  "status and bio": {
    caption:
      "the status, with when it clears, and the bio both show in full under the name; neither shows when unset.",
    args: {
      person: {
        ...people.rollo,
        bio: "fixes bikes on the stoop and lends out the pump.",
        status: { emoji: "\u{1f6b2}", text: "out riding", clearAt: Date.now() + 3_600_000 },
      },
    },
  },
  "editing alias": {
    caption: "the alias is being edited inline; save and cancel report back to the host.",
    args: {
      person: people.fritzi,
      presence: fritzi.presence,
      alias: fritzi.alias,
      aliasEditing: true,
      aliasDraft: fritzi.alias,
      fullId: fritzi.peerId,
      ...tagArgs(fritzi.tags),
      addedLabel: fritzi.addedLabel,
      addedAt: fritzi.addedAt,
    },
  },
  tagged: {
    caption:
      'a friend with two tags; each chip can be removed, "+ tag" opens a field that suggests the remaining tags as you type; the chevron shows them all, and a name that matches none is offered as a new tag.',
    args: tagged,
  },
  apps: {
    caption: "the apps a friend shows on their profile; ones you also use come first.",
    args: {
      ...tagged,
      apps: [{ app: "record shelf" }, { app: "freqhole", icon: freqholeIcon, shared: true }],
    },
  },
  "confirming remove": {
    caption: "the first remove press asks for confirmation inline, with \"also delete our conversation\" checked by default.",
    args: { removeStep: "confirming" },
  },
  removing: {
    caption: "while removal is in progress the confirm button is disabled.",
    args: { removeStep: "removing" },
  },
  "queued request": {
    caption:
      "a request you sent that has not reached the friend or a relay yet. resend hands it back to the outbox for another try; the friend controls show once they accept.",
    args: { pending: { delivery: "queued", onResend: resend } },
  },
  "resending request": {
    caption: "while the resend is handed to the outbox the button is disabled.",
    args: { pending: { delivery: "queued", onResend: fn(), resending: true } },
  },
  "sent request": {
    caption: "the request is on its way; nothing to do but wait.",
    args: { pending: { delivery: "sent" } },
  },
  "held request": {
    caption: "a relay holds the request until the friend comes online.",
    args: { pending: { delivery: "held" } },
  },
  "waiting request": {
    caption: "the friend has the request. a decline or ignore is never shown, so it stays waiting.",
    args: { pending: { delivery: "waiting" } },
  },
  "cancelling request": {
    caption:
      "cancelling a sent request asks for confirmation inline, the same as removing a friend. a queued copy never leaves; a later accept is dropped.",
    args: { pending: { delivery: "held" }, removeStep: "confirming" },
  },
} satisfies Record<string, { caption: string; args: Partial<DetailArgs> }>;
type StateName = keyof typeof states;

const meta = {
  title: "Components/Friends/Friend detail",
  component: FriendDetail,
  tags: ["autodocs"],
  parameters: {
    castFrame: "person",
    docs: {
      description: {
        component:
          "the details page for one friend: alias, peer id, tags, when they were added and a two-step remove. tags are the person's own private labels; a friend can have many. every edit is reported to the host; nothing is saved here.",
      },
    },
    haruspex: { flow: "F4" },
  },
  args: {
    person: people.rollo,
    presence: panelFriends.rollo.presence,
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
    onAddTag: fn(),
    onRemoveTag: fn(),
    onCreateTag: fn(),
    onRemove: fn(),
    onRemoveConfirm: fn(),
    onRemoveCancel: fn(),
  },
  render: (args) => {
    const [, updateArgs] = useArgs();
    return (
      <div style={{ "max-inline-size": "28rem" }}>
        <FriendDetail
          {...args}
          onAliasEdit={() => {
            args.onAliasEdit();
            updateArgs({ aliasEditing: true, aliasDraft: args.alias ?? "" });
          }}
          onAliasDraftChange={(value) => {
            args.onAliasDraftChange(value);
            updateArgs({ aliasDraft: value });
          }}
          onAliasSave={() => {
            args.onAliasSave();
            updateArgs({ aliasEditing: false, alias: args.aliasDraft || undefined });
          }}
          onAliasCancel={() => {
            args.onAliasCancel();
            updateArgs({ aliasEditing: false });
          }}
          onAddTag={(tag) => {
            args.onAddTag(tag);
            updateArgs(tagArgs([...args.tags, tag]));
          }}
          onRemoveTag={(tag) => {
            args.onRemoveTag(tag);
            updateArgs(tagArgs(args.tags.filter((item) => item !== tag)));
          }}
          onCreateTag={(tag) => {
            args.onCreateTag(tag);
            updateArgs({ tags: [...args.tags, tag] });
          }}
          onRemove={() => {
            args.onRemove();
            updateArgs({ removeStep: "confirming" });
          }}
          onRemoveConfirm={(choice) => {
            args.onRemoveConfirm(choice);
            updateArgs({ removeStep: "removing" });
          }}
          onRemoveCancel={() => {
            args.onRemoveCancel();
            updateArgs({ removeStep: "idle" });
          }}
        />
      </div>
    );
  },
} satisfies Meta<DetailArgs & { state?: "all" | StateName }>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "a nearby friend; every control works here. the alias, copy, tag picker and two-step remove update the page as a host would. turn autoplay on to watch it press each one.",
      },
    },
  },
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    // test-storybook does not apply useArgs updates, so this walk checks what reaches the host; the states story covers each resulting page.
    await userEvent.click(canvas.getByRole("button", { name: t("friends-detail-add-alias") }));
    await expect(args.onAliasEdit).toHaveBeenCalled();

    // the peer id row is the shared one: copy plus a QR code that opens full screen.
    await expect(canvas.getByRole("button", { name: t("panel-copy-peer-id") })).toBeVisible();
    await expect(canvas.getByRole("button", { name: t("panel-peer-id-qr") })).toBeVisible();

    // the tag picker: the chevron lists every remaining tag, typing filters them, and a new name becomes a tag.
    await userEvent.click(canvas.getByRole("button", { name: t("friends-detail-add-tag") }));
    const field = canvas.getByRole("combobox", { name: t("friends-detail-add-tag") });
    await waitFor(() => expect(field).toHaveFocus());
    await expect(await body.findByRole("option", { name: "hub nodes" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body.queryByRole("option", { name: "hub nodes" })).toBeNull());
    await userEvent.click(
      canvas.getByRole("button", { name: new RegExp(`${t("combobox-show-all")}$`) }),
    );
    await expect(await body.findByRole("option", { name: "hub nodes" })).toBeVisible();
    await userEvent.type(field, "porch");
    await expect(
      await body.findByRole("option", { name: t("friends-detail-create-tag", { tag: "porch" }) }),
    ).toBeVisible();
    await expect(body.queryByRole("option", { name: "hub nodes" })).toBeNull();
    await userEvent.keyboard("{Enter}");
    await expect(args.onCreateTag).toHaveBeenCalledWith("porch");
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: t("friends-detail-add-tag") })).toHaveFocus(),
    );

    await userEvent.click(canvas.getByRole("button", { name: t("friends-detail-remove") }));
    await expect(args.onRemove).toHaveBeenCalled();
  }),
};

export const States: Story = {
  ...statesStory(states, (args: DetailArgs) => (
    <div style={{ "max-inline-size": "28rem" }}>
      <FriendDetail {...args} />
    </div>
  )),
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const state = (name: StateName) => inState(canvasElement, name);

    const about = state("status and bio");
    await expect(about.getByText(/out riding/)).toBeVisible();
    await expect(about.getByText("fixes bikes on the stoop and lends out the pump.")).toBeVisible();
    await expect(
      canvasElement.querySelector("[data-state='status and bio'] .hx-person-about__clears"),
    ).toBeVisible();

    const rows = state("apps")
      .getByRole("list", { name: t("friends-detail-apps") })
      .querySelectorAll("[data-app]");
    await expect(rows[0]).toHaveAttribute("data-app", "freqhole");
    await expect(rows[0]?.querySelector("img")).not.toBeNull();
    await expect(rows[0]).toHaveTextContent(t("friends-detail-app-shared"));
    await expect(rows[rows.length - 1]).toHaveTextContent("record shelf");

    await userEvent.click(
      state("tagged").getByRole("button", { name: t("friends-remove-tag-label", { tag: "neighbors" }) }),
    );
    await expect(args.onRemoveTag).toHaveBeenCalledWith("neighbors");

    // removing a friend offers to delete the conversation too, checked by default.
    const confirming = state("confirming remove");
    const deleteChat = confirming.getByRole("checkbox", { name: t("friends-detail-also-delete-chat") });
    await expect(deleteChat).toBeChecked();
    await userEvent.click(deleteChat);
    await userEvent.click(confirming.getByRole("button", { name: t("friends-detail-remove-confirm") }));
    await expect(args.onRemoveConfirm).toHaveBeenLastCalledWith({ deleteChat: false, block: false });
    await userEvent.click(deleteChat);
    await userEvent.click(
      confirming.getByRole("button", { name: t("friends-detail-cancel") }),
    );
    await expect(args.onRemoveCancel).toHaveBeenCalled();
    await expect(
      state("removing").getByRole("button", { name: t("friends-detail-removing") }),
    ).toBeDisabled();

    const queued = state("queued request");
    await expect(queued.getByText(t("friends-pending-queued"))).toBeVisible();
    await expect(queued.queryByRole("button", { name: t("friends-detail-add-tag") })).toBeNull();
    await expect(queued.queryByRole("button", { name: t("friends-detail-remove") })).toBeNull();
    await userEvent.click(queued.getByRole("button", { name: t("friends-pending-resend") }));
    await expect(resend).toHaveBeenCalled();
    await expect(
      state("resending request").getByRole("button", { name: t("friends-pending-resending") }),
    ).toBeDisabled();
    for (const delivery of ["sent", "held", "waiting"] as const) {
      const pending = state(`${delivery} request`);
      await expect(pending.getByText(t(`friends-pending-${delivery}`))).toBeVisible();
      await expect(pending.queryByRole("button", { name: t("friends-pending-resend") })).toBeNull();
    }

    const cancel = state("cancelling request").getByRole("group", {
      name: t("friends-pending-remove-confirm-title"),
    });
    await expect(cancel).toHaveTextContent(t("friends-pending-remove-confirm-detail"));
    await userEvent.click(
      within(cancel).getByRole("button", { name: t("friends-pending-remove-confirm") }),
    );
    await expect(args.onRemoveConfirm).toHaveBeenCalled();
  }),
};
