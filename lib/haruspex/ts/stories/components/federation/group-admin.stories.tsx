import { AccessApproval, CreateGroup, GroupDetail, GroupList, type AccessApprovalView, type GroupDetailView, type GroupListItem } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { club } from "./fixtures";

type Args = {
  /** the group nancy administers; without one the create form opens. */
  group?: GroupDetailView;
  others: GroupListItem[];
  open: boolean;
  createStatus?: "failed";
  decision: AccessApprovalView["decision"];
} & Pick<Parameters<typeof CreateGroup>[0], "onCreate"> & Pick<Parameters<typeof GroupList>[0], "onOpen"> &
  Pick<Parameters<typeof GroupDetail>[0], "onAction" | "onMemberAction"> & Omit<Parameters<typeof AccessApproval>[0], "request">;

function GroupAdmin(args: Args) {
  const [group, setGroup] = createSignal(args.group);
  const [open, setOpen] = createSignal(args.open);
  const [request, setRequest] = createSignal<AccessApprovalView>({
    person: people.nancy, scope: "group", resource: club.name, message: "sluggo told me about the record club.",
    roles: ["member", "admin"], role: "member", decision: args.decision, lifetime: { kind: "never" },
  });
  return (
    <Show when={open() && group()} fallback={
      <>
        <Show when={!group()}>
          <CreateGroup open status={args.createStatus} onCreate={draft => {
            args.onCreate(draft);
            const { description: bio, ...card } = draft;
            setGroup({ ...card, bio, id: "new-group", role: "admin", members: [{ person: people.rollo, role: "admin", lifetime: { kind: "never" } }] });
          }} />
        </Show>
        <GroupList groups={[...(group() ? [group()!] : []), ...args.others]} onOpen={id => {
          args.onOpen(id);
          if (id === group()?.id) setOpen(true);
        }} />
      </>
    }>{current => (
      <GroupDetail group={current()} onAction={action => {
        args.onAction(action);
        if (action === "back") setOpen(false);
        if (action === "preview-invite") setGroup({ ...current(), invite: { person: people.fritzi, role: "member", grants: ["read club notes"] } });
        if (action === "invite" || action === "cancel-invite") setGroup({ ...current(), invite: undefined });
        if (action === "leave" || action === "cancel-leave") setGroup({ ...current(), leavePending: action === "leave" });
        if (action === "confirm-leave") { setGroup(undefined); setOpen(false); }
      }} onMemberAction={(id, action) => {
        args.onMemberAction?.(id, action);
        setGroup({ ...current(), members: current().members.flatMap(member =>
          member.person.id !== id ? [member] : action === "remove" ? [] : [{ ...member, role: action.role }]) });
      }} joinRequests={
        <Show when={current().id === club.id}>
          <AccessApproval request={request()} onRoleChange={role => {
            args.onRoleChange(role); setRequest(value => ({ ...value, role }));
          }} onLifetimeChange={lifetime => {
            args.onLifetimeChange(lifetime); setRequest(value => ({ ...value, lifetime }));
          }} onDecision={(...result) => {
            args.onDecision(...result);
            const [decision, role, lifetime] = result;
            setRequest(value => ({ ...value, decision }));
            if (decision === "approved" && role !== "viewer") {
              setGroup({ ...current(), members: [...current().members, { person: people.nancy, role, lifetime, canManage: true }] });
            }
          }} />
        </Show>
      } />
    )}</Show>
  );
}

const meta = {
  title: "Components/Federation/Group admin",
  parameters: { haruspex: { flow: "F20", needs: ["peer.groupAccess", "peer.accessRequests", "peer.grantLifetime"] } },
  args: {
    group: club, others: [], open: true, decision: "pending",
    onCreate: fn(), onOpen: fn(), onAction: fn(), onMemberAction: fn(), onRoleChange: fn(), onLifetimeChange: fn(), onDecision: fn(),
  },
  render: GroupAdmin,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  "members and join requests": { caption: "an admin manages members, previews an invite and decides a join request.", args: {} },
  "many groups": {
    caption: "groups are listed newest first and can be searched; a row opens the group's detail.",
    args: {
      group: { ...club, createdAt: Date.parse("2025-03-02T10:00:00Z") },
      open: false,
      others: [
        { id: "tape-swap", name: "tape swap", role: "member", bio: "mail a tape, get a tape.", accent: "teal", createdAt: "2025-09-14T10:00:00Z" },
        { id: "night-shift", name: "night shift radio", role: "member", bio: "late-night show notes.", accent: "violet", createdAt: "2024-11-20T10:00:00Z" },
      ],
    },
  },
  "invite preview": {
    caption: "an invite preview lists what the invited person will be able to do.",
    args: { group: { ...club, invite: { person: people.fritzi, role: "member", grants: ["read club notes", "contribute to club playlists"] } } },
  },
  "confirm leave": { caption: "leaving asks for confirmation first.", args: { group: { ...club, leavePending: true } } },
  "expired join request": { caption: "a join request that expired before a decision.", args: { decision: "expired" } },
  create: { caption: "no groups yet: the list is empty and the create form is open.", args: { group: undefined, open: false } },
  "create failed": { caption: "creating the group failed.", args: { group: undefined, open: false, createStatus: "failed" } },
} satisfies Record<string, { caption: string; args: Partial<Args> }>;

export const States: Story = {
  ...statesStory(states, GroupAdmin),
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);

    const many = inState(canvasElement, "many groups");
    const rows = () => many.getAllByRole("listitem").map(row => row.querySelector("[data-row-trigger]")?.getAttribute("aria-label"));
    const labels = (...names: string[]) => names.map(name => t("groups-open-group", { name }));
    await expect(rows()).toEqual(labels("tape swap", "record club", "night shift radio"));
    await expect(many.queryByRole("button", { name: t("groups-open") })).not.toBeInTheDocument();
    await userEvent.type(many.getByRole("searchbox"), "night");
    await expect(rows()).toEqual(labels("night shift radio"));
    await userEvent.clear(many.getByRole("searchbox"));
    await userEvent.click(many.getByRole("button", { name: t("groups-open-group", { name: "record club" }) }));
    await userEvent.click(many.getByRole("button", { name: t("groups-back") }));
    await expect(many.getByRole("searchbox")).toBeVisible();

    const create = inState(canvasElement, "create");
    const name = "session archives";
    const bio = "trade recordings from late-night radio.";
    await userEvent.type(create.getByRole("textbox", { name: t("groups-name") }), name);
    await userEvent.type(create.getByRole("textbox", { name: t("groups-description") }), bio);
    await userEvent.click(create.getByRole("button", { name: t("groups-create") }));
    await userEvent.click(create.getByRole("button", { name: t("groups-open-group", { name }) }));
    await expect(create.getByRole("heading", { name })).toBeVisible();
    await expect(create.getByText(bio)).toBeVisible();
  }),
};
