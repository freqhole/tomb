import { FriendDetail } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import { For, type ComponentProps } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { freqholeIcon } from "../../_data/apps/sample-apps";
import { panelFriends, people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { tagArgs } from "./fixtures";

type DetailArgs = ComponentProps<typeof FriendDetail>;

const sluggo = panelFriends.sluggo;
const fritzi = panelFriends.fritzi;
const tagged = {
  person: people.sluggo,
  presence: sluggo.presence,
  shortId: sluggo.shortId,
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
      shortId: fritzi.shortId,
      fullId: fritzi.peerId,
      ...tagArgs(fritzi.tags),
      addedLabel: fritzi.addedLabel,
      addedAt: fritzi.addedAt,
    },
  },
  copied: {
    caption: "after copying, a status message confirms the full peer id was copied.",
    args: { copied: true },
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
    caption: "the first remove press asks for confirmation inline.",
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
          onCopyId={(id) => {
            args.onCopyId(id);
            updateArgs({ copied: true });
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
          onRemoveConfirm={() => {
            args.onRemoveConfirm();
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

    await userEvent.click(canvas.getByRole("button", { name: t("friends-detail-copy-id") }));
    await expect(args.onCopyId).toHaveBeenCalledWith(args.fullId);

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
  args: {
    state: "friend",
  },

  tags: ["!autodocs"],
  argTypes: { state: { control: "select", options: Object.keys(states) } },

  parameters: {
    castFrame: false,
    controls: { include: ["state"] },
    haruspex: {
      states: Object.fromEntries(Object.entries(states).map(([name, s]) => [name, s.caption])),
    },
    docs: {
      description: {
        story:
          "one state of the page at a time; pick it here or with the `state` control. with autoplay on (always in test-storybook) every state is stacked so each one is checked.",
      },
    },
  },

  render: (args, { globals }) => {
    const shown = () => (globals.autoplay === "on" ? "all" : (args.state ?? "friend"));
    return (
      <div style={{ display: "grid", gap: "2rem", "max-inline-size": "28rem" }}>
        <For
          each={(Object.keys(states) as StateName[]).filter(
            (name) => shown() === "all" || shown() === name,
          )}
        >
          {(name) => (
            <div data-state={name}>
              <FriendDetail {...args} {...states[name].args} />
            </div>
          )}
        </For>
      </div>
    );
  },

  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const state = (name: StateName) =>
      within(canvasElement.querySelector<HTMLElement>(`[data-state="${name}"]`)!);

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
      state("confirming remove").getByRole("button", { name: t("friends-detail-cancel") }),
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
