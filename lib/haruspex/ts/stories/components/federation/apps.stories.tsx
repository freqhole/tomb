import { AppDetail, type AppDetailActions, type AppInviteView, type FriendView, type AppKnockView, type AppRelayView, type AppView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { castNames, people } from "../../_data/cast";
import { createSampleAppDirectory } from "../../_data/apps/sample-apps";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";
import { Pane, Stage } from "../../_stage/stage";

interface AppDetailDemoProps {
  appId: string;
  onBack: () => void;
  bare?: boolean;
  /** how many access requests freqhole holds (two unless set). */
  knocks?: number;
  /** relay settings layered over the sample app. */
  relay?: AppRelayView;
  relayUse?: AppView["relayUse"];
  /** flips the app's relay provider state live, over the state's own value. */
  provides?: boolean;
  onKnock?: NonNullable<AppDetailActions["onKnock"]>;
  onRelayUse?: NonNullable<AppDetailActions["onRelayUse"]>;
  onRelayHolding?: NonNullable<AppDetailActions["onRelayHolding"]>;
  onCreateInvite?: NonNullable<AppDetailActions["onCreateInvite"]>;
  onRevokeInvite?: NonNullable<AppDetailActions["onRevokeInvite"]>;
  onSendInvite?: NonNullable<AppDetailActions["onSendInvite"]>;
  /** how nancy relates to the app, over the sample directory's value. */
  access?: AppView["access"];
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-28T12:00:00Z");
// the secret rides in the fragment, never the query; the token is fake.
const inviteLink = (token: string) => `https://freqhole.example/#share/${token}`;
const sampleInvites = (): AppInviteView[] => [
  { id: "inv-open", role: "member", link: inviteLink("aW52aXRlLW9wZW4tbWVtYmVyLWZyZXFob2xl"), status: "open", uses: 1, maxUses: 5,
    expiresAt: NOW + 6 * DAY, joined: [people.rollo] },
  { id: "inv-used", role: "viewer", link: inviteLink("aW52aXRlLXVzZWQtYWRtaW4"), status: "used", uses: 1, maxUses: 1, joined: [people.irma] },
  { id: "inv-expired", role: "member", link: inviteLink("aW52aXRlLWV4cGlyZWQ"), status: "expired", uses: 0, maxUses: 1, expiresAt: NOW - 2 * DAY },
];
// nancy's friends; sluggo and rollo are already in freqhole, so only the others can be sent an invite,
// and there are enough of them that the picker offers a search.
const friends: FriendView[] = (["sluggo", "rollo", "agnes", "irma", "fritzi", "butch", "oona"] as const).map(name => ({ person: people[name], presence: "online" }));

function AppDetailDemo(props: AppDetailDemoProps) {
  const directory = createSampleAppDirectory(name => people[name], castNames, { knocks: props.knocks });
  // trust shown here mirrors the admin authority's current direct signals.
  const trust: Record<string, AppKnockView["trust"]> = {
    [people.agnes.id]: { apps: ["skein"] },
    [people.phil.id]: { newIdentity: true },
    [people.irma.id]: { friend: true },
  };
  const [open, setOpen] = createSignal(true);
  const [use, setUse] = createSignal(props.relayUse);
  const [holds, setHolds] = createSignal(props.relay?.holdsForMembers);
  const [invites, setInvites] = createSignal(sampleInvites());
  const app = (): AppView | undefined => {
    const found = directory.apps.find(current => current.id === props.appId);
    const entry = found && {
      ...found,
      ...props.access ? { access: props.access } : {},
      ...found.knocks ? { knocks: found.knocks.map(knock => ({ ...knock, trust: trust[knock.person.id] })) } : {},
      ...found.access === "admin" ? { invites: invites() } : {},
    };
    const relay = props.relay && { ...props.relay, provides: props.provides ?? props.relay.provides, holdsForMembers: holds() };
    return entry && relay ? { ...entry, relay, relayUse: use() } : entry;
  };
  const actions: AppDetailActions | undefined = props.bare ? undefined : {
    ...directory,
    // the spec's approval; app hosts cannot take an expiry yet.
    canSetLifetime: true,
    onKnock: (appId, request) => {
      props.onKnock?.(appId, request);
      directory.onKnock?.(appId, request);
    },
    onRelayUse: (appId, use) => {
      setUse(use);
      props.onRelayUse?.(appId, use);
    },
    onRelayHolding: (appId, holdsForMembers) => {
      setHolds(holdsForMembers);
      props.onRelayHolding?.(appId, holdsForMembers);
    },
    onCreateInvite: async (appId, draft) => {
      await props.onCreateInvite?.(appId, draft);
      const invite: AppInviteView = {
        id: `inv-${invites().length + 1}`, role: draft.role, link: inviteLink(btoa(`invite-${invites().length + 1}-${draft.role}`)), status: "open", uses: 0,
        maxUses: draft.maxUses, recipient: draft.recipient,
        expiresAt: draft.expiresInHours ? Date.now() + draft.expiresInHours * 3_600_000 : draft.expiresInDays && NOW + draft.expiresInDays * DAY,
      };
      setInvites(current => [invite, ...current]);
      return invite;
    },
    onRevokeInvite: (appId, inviteId) => {
      setInvites(current => current.map(invite => invite.id === inviteId ? { ...invite, status: "revoked" } : invite));
      props.onRevokeInvite?.(appId, inviteId);
    },
    onSendInvite: async (appId, inviteId, friendId) => {
      return await props.onSendInvite?.(appId, inviteId, friendId) ?? { ok: true };
    },
  };
  return (
    <Stage ariaLabel="app detail">
      <Pane cast="nancy" name={`${people.nancy.name} · app`}>
        <Show when={open()} fallback={<button type="button" class="hx-button hx-button--secondary" onClick={() => setOpen(true)}>reopen</button>}>
          <Show when={app()}>{current => (
            <AppDetail app={current()} actions={actions} username={people.nancy.name} selfId={people.nancy.id} friends={friends}
              friendIdentity={friend => friend.person.id}
              onBack={() => { props.onBack(); setOpen(false); }} />
          )}</Show>
        </Show>
      </Pane>
    </Stage>
  );
}

const MIB = 1024 * 1024;

const meta = {
  title: "Components/Federation/Apps/App detail",
  component: AppDetailDemo,
  tags: ["autodocs"],
  parameters: {
    haruspex: { flow: "F8" },
    docs: { description: { component: "one app: what it is, whether you can get in, a request to get in when you cannot, and for its admins the pending requests, invites, details and members." } },
  },
  args: { appId: "freqhole", onBack: fn(), onKnock: fn(), onRelayUse: fn(), onRelayHolding: fn(), onCreateInvite: fn(async () => undefined), onRevokeInvite: fn(), onSendInvite: fn(async () => ({ ok: true as const })) },
  render: args => <AppDetailDemo {...args} />,
} satisfies Meta<typeof AppDetailDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { knocks: 3 },
  parameters: { docs: { description: { story: "an app nancy runs: three people ask to get in, so the requests fold into an open section; agnes is in one of her apps, phil is new to her, and irma is her friend. approve agnes, find a member, and edit its details." } } },
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "freqhole" })).toBeVisible();
    // past two requests the section folds, open by default; a pile can be ignored at once.
    await expect(await canvas.findByRole("button", { name: new RegExp(`^${t("apps-requests")}`) })).toHaveAttribute("aria-expanded", "true");
    const requests = within(canvas.getByRole("region", { name: new RegExp(t("apps-requests")) }));
    const agnesCard = t("apps-knock-card", { name: "agnes", app: "freqhole" });
    // the requests and members load from the app's admin commands.
    const agnes = within(await requests.findByRole("article", { name: agnesCard }));
    await expect(agnes.getByText(t("apps-knock-other-apps", { apps: "skein" }))).toBeVisible();
    await expect(within(requests.getByRole("article", { name: t("apps-knock-card", { name: people.phil.name, app: "freqhole" }) })).getByText(t("apps-knock-new"))).toBeVisible();
    await expect(requests.getByRole("button", { name: t("apps-requests-ignore-all") })).toBeVisible();
    // approve preselects the least privileged role; the chevron picks another, and the button names it.
    const asRole = (role: string) => t("apps-knock-approve-as", { role: t(`groups-role-${role as "viewer"}`) });
    await expect(agnes.getByRole("button", { name: asRole("viewer") })).toBeVisible();
    await userEvent.click(agnes.getByRole("button", { name: t("apps-knock-approve-role", { name: "agnes" }) }));
    await expect(await within(document.body).findByRole("menuitem", { name: t("groups-role-admin") })).toBeVisible();
    await userEvent.click(await within(document.body).findByRole("menuitem", { name: t("groups-role-member") }));
    await userEvent.click(agnes.getByRole("button", { name: asRole("member") }));
    await waitFor(() => expect(requests.queryByRole("article", { name: agnesCard })).toBeNull());
    // the irma card says she is a friend; the section stays folded as the pile shrinks.
    await expect(requests.getByText(t("apps-knock-friend"))).toBeVisible();
    // members and invites stay folded until opened.
    await userEvent.click(canvas.getByRole("button", { name: new RegExp(`^${t("apps-members")}`) }));
    const members = within(canvas.getByRole("region", { name: new RegExp(t("apps-members")) }));
    await expect(await members.findByText("agnes")).toBeVisible();
    await expect(members.getByRole("combobox", { name: t("apps-member-role", { name: "agnes" }) })).toHaveValue("member");
    await userEvent.type(members.getByRole("searchbox"), "rol");
    await expect(members.queryByText("agnes")).toBeNull();
    await expect(members.getByText("rollo")).toBeVisible();
    // each member's role is a dropdown that saves on change, next to an x that asks before removing.
    const rolloRole = members.getByRole("combobox", { name: t("apps-member-role", { name: "rollo" }) });
    await userEvent.selectOptions(rolloRole, "viewer");
    await waitFor(() => expect(rolloRole).toHaveValue("viewer"));
    await userEvent.click(members.getByRole("button", { name: t("apps-remove-member", { name: "rollo" }) }));
    await expect(members.getByText(t("apps-remove-member-detail"))).toBeVisible();
    await userEvent.click(members.getByRole("button", { name: t("friends-detail-cancel") }));
    await userEvent.clear(members.getByRole("searchbox"));
    // your own row shows your role, with nothing to change.
    await expect(members.queryByRole("combobox", { name: t("apps-member-role", { name: "nancy" }) })).toBeNull();

    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit") }));
    // editing is its own screen: no requests or members around the form.
    await expect(canvas.queryByRole("region", { name: new RegExp(t("apps-members")) })).toBeNull();
    const name = canvas.getByRole("textbox", { name: t("apps-edit-name") });
    await userEvent.clear(name);
    await userEvent.type(name, "freqhole radio");
    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit-save") }));
    await expect(await canvas.findByRole("heading", { name: "freqhole radio" })).toBeVisible();
    // the icon can be replaced but the app host cannot clear it, so no remove is offered.
    await userEvent.click(canvas.getByRole("button", { name: t("apps-edit") }));
    await expect(canvas.queryByRole("button", { name: t("apps-edit-icon-remove") })).toBeNull();
  }),
};


const states = {
  member: { caption: "an app nancy is a member of; no admin sections.", args: { appId: "skein" } },
  "waiting after a restore": {
    caption: "nancy restored onto a new device and was in skein before. the app shows as hers again, but grants nothing until skein's host confirms her.",
    args: { appId: "skein", access: "waiting" },
  },
  "two requests": { caption: "two people asking: the requests stay a plain section, with ignore all for a burst of spam.", args: { appId: "freqhole", knocks: 2 } },
  "no requests": { caption: "nobody is asking to get in.", args: { appId: "freqhole", knocks: 0 } },
  "request access": { caption: "an app nancy cannot get into yet; she asks with a message.", args: { appId: "playlistz" } },
  invites: {
    caption: "nancy invites people to freqhole: a viewer invite good for five (invites never grant admin), shared by link, QR or a friend's inbox; she can revoke an open one, and sees used and expired ones.",
    args: { appId: "freqhole" },
  },
  "no details": { caption: "an app with no actions to load shows that there are no details.", args: { appId: "canvas", bare: true } },
  "request access relay": {
    caption: "asking to get into an app that relays: using it as a relay is on unless the person turns it off.",
    args: { appId: "playlistz", relay: { provides: true } },
  },
  "admin relay holding": {
    caption: "the app's side: its admins decide whether it holds items for members, and see what that takes.",
    args: {
      appId: "freqhole",
      relayUse: "use",
      relay: {
        provides: true,
        holdsForMembers: true,
        retentionDays: 30,
        storage: { used: 120 * MIB, allowed: 1024 * MIB, datasets: [{ name: "messages", bytes: 80 * MIB }, { name: "friends", bytes: 40 * MIB }] },
      },
    },
  },
} satisfies Record<string, { caption: string; args: Partial<AppDetailDemoProps> }>;

export const States: Story = {
  ...statesStory(states, (args: AppDetailDemoProps) => <AppDetailDemo {...args} />),
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);

    const member = inState(canvasElement, "member");
    await expect(member.getByText(t("apps-access-member"))).toBeVisible();
    await expect(member.queryByRole("region", { name: new RegExp(t("apps-members")) })).toBeNull();

    const waiting = inState(canvasElement, "waiting after a restore");
    await expect(waiting.getByText(t("apps-access-waiting"))).toBeVisible();
    await expect(waiting.queryByText(t("apps-access-member"))).toBeNull();

    const two = inState(canvasElement, "two requests");
    const twoRequests = within(two.getByRole("region", { name: new RegExp(t("apps-requests")) }));
    await expect(await twoRequests.findAllByRole("article")).toHaveLength(2);
    await expect(two.queryByRole("button", { name: new RegExp(`^${t("apps-requests")}`) })).toBeNull();
    await userEvent.click(twoRequests.getByRole("button", { name: t("apps-requests-ignore-all") }));
    await userEvent.click(within(twoRequests.getByRole("region", { name: t("apps-requests-ignore-all") })).getByRole("button", { name: t("apps-requests-ignore-all") }));
    await expect(await twoRequests.findByText(t("apps-requests-none"))).toBeVisible();

    const none = inState(canvasElement, "no requests");
    await expect(await within(none.getByRole("region", { name: new RegExp(t("apps-requests")) })).findByText(t("apps-requests-none"))).toBeVisible();
    await expect(none.queryByRole("button", { name: t("apps-requests-ignore-all") })).toBeNull();

    const request = inState(canvasElement, "request access");
    await userEvent.type(request.getByRole("textbox", { name: t("knock-request-message") }), "sluggo said to ask you");
    await userEvent.click(request.getByRole("button", { name: t("access-knock-label") }));
    await expect(await request.findByText(t("access-knock-pending"))).toBeVisible();

    const inviting = inState(canvasElement, "invites");
    const invites = () => within(inviting.getByRole("region", { name: new RegExp(`^${t("apps-invites")}`) }));
    const inviteList = () => within(invites().getByRole("list", { name: t("apps-invites") }));
    await userEvent.click(inviting.getByRole("button", { name: new RegExp(`^${t("apps-invites")}`) }));
    await expect(invites().getByText(t("apps-invite-joined", { names: "rollo" }))).toBeVisible();
    // status pills narrow the list.
    await userEvent.click(invites().getByRole("button", { name: t("apps-invite-filter-expired") }));
    await expect(invites().queryByText(t("apps-invite-joined", { names: "rollo" }))).toBeNull();
    await userEvent.click(invites().getByRole("button", { name: t("apps-invite-filter-expired") }));
    await expect(inviteList().getByText(t("apps-invite-status-used"))).toBeVisible();
    await expect(inviteList().getByText(t("apps-invite-status-expired"))).toBeVisible();
    await userEvent.click(inviting.getByRole("button", { name: t("apps-invite-add") }));
    await expect(inviting.getByRole("heading", { name: t("apps-invite-title", { app: "freqhole" }) })).toBeVisible();
    await userEvent.click(inviting.getByLabelText(t("apps-invite-uses-count", { count: 5 })));
    await expect(inviting.queryByLabelText(t("groups-role-admin"))).toBeNull();
    await userEvent.click(inviting.getByRole("button", { name: t("apps-invite-create") }));
    await expect(args.onCreateInvite).toHaveBeenCalledWith("freqhole", { role: "viewer", expiresInDays: 7, maxUses: 5 });
    await expect(await inviting.findByRole("heading", { name: t("apps-invite-ready") })).toBeVisible();
    // the secret rides in the fragment.
    await expect(inviting.getByText(/^https:\/\/freqhole\.example\/#share\//)).toBeVisible();
    await expect(await inviting.findByRole("img", { name: t("apps-invite-qr") })).toBeVisible();
    // send it to a friend's inbox; friends already in the app are not offered.
    await userEvent.click(inviting.getByRole("button", { name: t("apps-invite-send") }));
    const picker = within(inviting.getByRole("region", { name: t("friend-picker-title") }));
    await expect(picker.queryByText(people.sluggo.name)).toBeNull();
    await userEvent.type(picker.getByRole("searchbox", { name: t("friend-picker-search") }), "agn");
    await userEvent.click(picker.getByRole("button", { name: t("groups-send-invite") }));
    await expect(args.onCreateInvite).toHaveBeenCalledWith("freqhole", expect.objectContaining({ role: "viewer", maxUses: 1, recipient: people.agnes.id }));
    await expect(args.onSendInvite).toHaveBeenCalledWith("freqhole", "inv-5", people.agnes.id);
    await expect(await inviting.findByText(t("apps-invite-only-for", { name: people.agnes.name }))).toBeVisible();
    await expect(await inviting.findByText(t("apps-invite-sent", { name: people.agnes.name }))).toBeVisible();
    await userEvent.click(inviting.getByRole("button", { name: t("apps-invite-done") }));
    const shareMember = t("apps-invite-share", { role: t("groups-role-member") });
    await waitFor(() => expect(invites().getAllByRole("button", { name: shareMember })).toHaveLength(1));
    await userEvent.click(invites().getByRole("button", { name: shareMember }));
    await userEvent.click(inviting.getByRole("button", { name: t("apps-invite-revoke") }));
    await expect(args.onRevokeInvite).toHaveBeenCalledWith("freqhole", "inv-open");
    await expect(await inviteList().findByText(t("apps-invite-status-revoked"))).toBeVisible();

    await expect(inState(canvasElement, "no details").getByText(t("apps-no-details"))).toBeVisible();

    const requestRelay = inState(canvasElement, "request access relay");
    await expect(requestRelay.getByRole("switch", { name: t("apps-relay-use") })).toBeChecked();
    // a "?" next to the label explains what relaying means, inline.
    const relayHelp = requestRelay.getByRole("button", { name: t("settings-help-about", { label: t("apps-relay-use") }) });
    await userEvent.click(relayHelp);
    await expect(relayHelp).toHaveAttribute("aria-expanded", "true");
    await expect(requestRelay.getByText(t("apps-relay-use-help", { app: "playlistz" }))).toBeVisible();
    await userEvent.click(requestRelay.getByRole("button", { name: t("access-knock-label") }));
    await expect(args.onKnock).toHaveBeenCalledWith("playlistz", expect.objectContaining({ useRelay: true }));

    const holding = within(inState(canvasElement, "admin relay holding").getByRole("region", { name: t("apps-relay-holding") }));
    await expect(holding.getByText(t("storage-size-mib", { value: 80 }))).toBeVisible();
    await userEvent.click(holding.getByRole("switch", { name: t("apps-relay-hold") }));
    await expect(args.onRelayHolding).toHaveBeenCalledWith("freqhole", false);
    // the admin's own relay toggle stays, saying the app isn't a relay right now.
    const adminRelay = inState(canvasElement, "admin relay holding").getByRole("switch", { name: t("apps-relay-use") });
    await expect(adminRelay).toBeEnabled();
    await expect(adminRelay).toHaveAccessibleDescription(t("apps-relay-not-providing", { app: "freqhole" }));
  }),
};

const skeinRelay = { key: "skein-relay", provides: true, checkedAt: Date.parse("2026-12-27T12:00:00Z"), retentionDays: 30 };
const relayStates = {
  "provides and on": { caption: "the app offers a relay and the member uses it (the default).", args: { relay: skeinRelay } },
  "provides and off": { caption: "the app offers a relay and the member turned it off.", args: { relay: skeinRelay, relayUse: "off" } },
  "not providing right now": {
    caption: "the app stopped relaying after the member chose: the toggle stays usable and keeps the choice, with one line saying the app isn't a relay right now.",
    args: { relay: { ...skeinRelay, provides: false }, relayUse: "off" },
  },
  "not providing, never chose": {
    caption: "the app isn't relaying and the member never chose: nothing to ask, so no toggle.",
    args: { relay: { ...skeinRelay, provides: false } },
  },
  "never offered": { caption: "an app that never offered a relay never asks.", args: {} },
} satisfies Record<string, { caption: string; args: Partial<AppDetailDemoProps> }>;

/** the per-app relay toggle (relay spec 2.2b). the `provides` control flips the provider state live; the choice never resets. */
export const RelayToggle: Story = {
  ...statesStory(relayStates, (args: AppDetailDemoProps) => <AppDetailDemo {...args} appId="skein" />),
  argTypes: { ...statesStory(relayStates, () => null).argTypes, provides: { control: "boolean" } },
  parameters: { ...statesStory(relayStates, () => null).parameters, controls: { include: ["state", "provides"] } },
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const toggle = (state: string) => inState(canvasElement, state).queryByRole("switch", { name: t("apps-relay-use") });

    await expect(inState(canvasElement, "provides and on").getByText(t("apps-relay-retention", { days: 30 }))).toBeVisible();
    await expect(toggle("provides and on")).toBeChecked();
    await userEvent.click(toggle("provides and on")!);
    await expect(args.onRelayUse).toHaveBeenCalledWith("skein", "off");
    await expect(toggle("provides and on")).not.toBeChecked();

    await expect(toggle("provides and off")).not.toBeChecked();
    await userEvent.click(toggle("provides and off")!);
    await expect(args.onRelayUse).toHaveBeenLastCalledWith("skein", "use");

    await expect(toggle("not providing right now")).toBeEnabled();
    await expect(toggle("not providing right now")).not.toBeChecked();
    await expect(toggle("not providing right now")).toHaveAccessibleDescription(t("apps-relay-not-providing", { app: "skein" }));
    await expect(inState(canvasElement, "not providing right now").queryByText(t("apps-relay-retention", { days: 30 }))).toBeNull();

    await expect(toggle("not providing, never chose")).toBeNull();

    await expect(toggle("never offered")).toBeNull();
  }),
};
