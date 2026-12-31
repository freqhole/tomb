import { createRemotePeer } from "@freqhole/haruspex/peer";
import {
  Button, SocialPanel, Toast, memorySource, navigate, useT,
  type AppView, type DeviceLinkView, type InboxRowView,
  type SocialPanelProps, type SocialPanelRoute,
} from "@freqhole/haruspex/solid/ui";
import { castKey } from "@freqhole/haruspex/testing";
import { createMemo, createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

type Flow = {
  kind: string;
  summary: InboxRowView["summary"];
  heading?: Extract<InboxRowView["summary"], { values?: never }>["key"];
  id?: string;
  newDevice?: boolean;
};
type Args = { flow: Flow; act: (id: string, action: string, value?: unknown) => void };
const idOf = (flow: Flow) => flow.id ?? flow.kind;
const noop = () => {};
const app = "record club";
const mix = "winter mix";
const group = "tape swap";
const words = ["parrot", "ocean", "garden", "bluebird"];
const code = "river moss cedar fern";
const offer = "hx-link:sample-offer";
const { nancy, sluggo, rollo } = people;
// the app as its admin sees it once sluggo has joined through nancy's invite.
const joinedApp = (id: string): AppView => ({
  id, name: app, access: "admin",
  members: [{ person: nancy, role: "admin" }, { person: rollo, role: "member" }, { person: sluggo, role: "viewer" }],
  invites: [{ id: "invite", role: "viewer", link: "https://record.club/join#invite", status: "open", uses: 1, maxUses: 5, joined: [sluggo] }],
});

function NotificationFlow(props: Args) {
  const t = useT();
  const flow = props.flow;
  const id = idOf(flow);
  const target = { id, kind: flow.kind };
  const [toast, setToast] = createSignal(true);
  const [open, setOpen] = createSignal(false);
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const createdAt = Date.now();
  const [entry, setEntry] = createSignal<InboxRowView>({
    id, kind: flow.kind, target, summary: flow.summary, createdAt, state: "unread", from: sluggo,
    category: flow.kind === "request-failed" ? "outgoing" : flow.kind === "share" ? "shares" : "incoming",
    request: flow.kind === "friend-request" ? { id, person: sluggo, status: "pending", direction: "incoming" } : undefined,
    outbox: flow.kind === "request-failed" ? { target: sluggo, status: "failed", firstSentAt: createdAt, attempts: 8 } : undefined,
  });
  const [decided, setDecided] = createSignal(false);
  const [link, setLink] = createSignal<DeviceLinkView>(flow.newDevice ? { status: "compare", words } : { status: "code", code });
  const peer = createRemotePeer({
    onEvent: () => noop,
    async call(request) {
      if (request.method === "groupRespondToInvite") {
        props.act(id, String(request.params.answer));
        return { ok: true, value: null };
      }
      return { ok: true, value: {
        key: castKey("nancy"), name: nancy.name, edges: [], pendingRequests: [], outboundRequests: [],
        online: [], connection: "online", audience: "friends", reachability: "friends", findings: [],
        groups: { owned: [], memberOf: [], invites: [{
          row: {}, body: { groupId: group, inviteId: id, owner: castKey("sluggo"), card: { name: group }, status: "pending" },
        }] },
      } };
    },
  });
  const activate = () => {
    setToast(false);
    setRoute(navigate(target));
    setOpen(true);
  };
  const inbox: SocialPanelProps["inbox"] = {
    getEntry: key => key === id ? entry() : undefined,
    list: filter => memorySource(createMemo(() => {
      const item = entry();
      return (!filter.categories.length || filter.categories.includes(item.category))
        && (!filter.unread || item.state === "unread")
        && item.state !== "dismissed" && (filter.handled === (item.state === "resolved")) ? [item] : [];
    })),
    get actionable() { return entry().state === "unread" ? 1 : 0; },
    act: (key, action) => {
      props.act(key, action);
      setEntry(item => ({ ...item, state: "resolved", request: item.request && { ...item.request, status: "accepted" } }));
    },
    onOpen: item => props.act(item.id, "open"),
    setState: (_key, state) => { setEntry(item => ({ ...item, state })); },
    dismissAll: () => {
      const before = entry();
      setEntry({ ...before, state: "dismissed" });
      return { undoMs: 15_000, undo: () => { setEntry(before); } };
    },
    outbox: {
      retry: key => {
        props.act(key, "retry");
        setEntry(item => ({ ...item, outbox: { ...item.outbox!, status: "pending", attempts: item.outbox!.attempts + 1 } }));
      },
      cancel: key => props.act(key, "cancel"),
    },
  };
  const title = () => {
    const message = flow.summary;
    const translate = t as (key: typeof message.key, values?: typeof message.values) => string;
    return translate(message.key, message.values);
  };
  return <main>
    <Show when={toast()}><Toast message={title()} action={
      <Button variant="secondary" onClick={activate}>{t("inbox-notification-open")}</Button>
    } /></Show>
    <SocialPanel peer={peer} chat="off" open={open()} onOpenChange={setOpen} route={route()} onRouteChange={setRoute}
      dismissOnClickOutside={false}
        inbox={inbox} appDirectory={{ canSetLifetime: true, apps: [flow.kind === "admin-event" ? joinedApp(id) : { id, name: app, access: flow.kind === "knock" ? "admin" : "member" }] }}
      shares={{ shares: [{ id, title: mix, kind: "share", safe: true, action: "open" }], onAction: props.act }}
      security={{ devices: [{ id: "laptop", name: "nancy laptop", current: true, active: true, kind: "this-device" }],
        onLinkDevice: noop, onEdit: noop, onReplaceKey: noop, onRemove: noop, onLostOrStolen: noop, onAddSecurityKey: noop }}
      knockRequest={key => key === id ? {
        app, roles: ["viewer", "member", "admin"], lifetime: true,
        knock: { id, person: sluggo, receivedAt: createdAt, message: "i'd like to join the listening nights.", trust: { mutualFriends: [rollo.name] } },
        onDecision: decided() ? undefined : (...[next, selected]) => { props.act(id, next, selected); setDecided(true); },
      } : undefined}
      deviceLink={key => key === id ? {
        model: link(), challengeOffer: { text: offer, expiresAt: createdAt + 300_000 },
        onRetry: noop, onConfirm: ok => { props.act(id, "confirm", ok); setLink({ status: ok ? "approved" : "denied" }); },
      } : undefined} />
    <Show when={open() && flow.kind === "device-link" && link().status === "code"}>
      <Toast message={t("inbox-notification-device-compare")} action={<Button variant="secondary"
        onClick={() => setLink({ status: "compare", words })}>{t("devices-link-words")}</Button>} />
    </Show>
  </main>;
}

type Check = (canvas: ReturnType<typeof within>, t: ReturnType<typeof useT>, act: Args["act"]) => Promise<void>;
type State = { caption: string; args: { flow: Flow }; check?: Check };

const confirmLink: Check = async (canvas, t, act) => {
  await expect(canvas.getByText(words.join(" "))).toBeVisible();
  await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words-match") }));
  await expect(act).toHaveBeenCalledWith("device-link", "confirm", true);
  await expect(canvas.getByText(t("devices-link-approved"))).toBeVisible();
};

const states = {
  "friend request": {
    caption: "a friend request opens its review; back returns to the inbox row.",
    args: { flow: { kind: "friend-request", summary: { key: "inbox-summary-friend" }, heading: "inbox-review-request" } },
    check: async (canvas, t) => {
      await expect(canvas.getByRole("button", { name: t("requests-action-accept") })).toBeVisible();
      await userEvent.click(canvas.getByRole("button", { name: t("primitives-back") }));
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-summary-friend") }));
      await expect(canvas.getByRole("heading", { name: t("inbox-review-request") })).toBeVisible();
    },
  },
  "group invite": {
    caption: "a group invite opens the invitations with accept.",
    args: { flow: { kind: "group-invite", summary: { key: "inbox-summary-group" }, heading: "groups-invitations" } },
    check: async (canvas, t, act) => {
      await expect(canvas.getByText(group)).toBeVisible();
      await userEvent.click(canvas.getByRole("button", { name: t("groups-invitation-accept") }));
      await expect(act).toHaveBeenCalledWith("group-invite", "accept");
    },
  },
  share: {
    caption: "a share opens the shares list.",
    args: { flow: { kind: "share", summary: { key: "inbox-summary-share", values: { title: mix } }, heading: "inbox-shares" } },
    check: async (canvas, t, act) => {
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-share-open", { title: mix }) }));
      await expect(act).toHaveBeenCalledWith("share", "open");
    },
  },
  "access request": {
    caption: "an access request opens the app's requests; approve names the role, the chevron picks another.",
    args: { flow: { kind: "knock", summary: { key: "inbox-notification-access-request-app", values: { app } }, heading: "apps-requests" } },
    check: async (canvas, t, act) => {
      await userEvent.click(canvas.getByRole("button", { name: t("apps-knock-approve-role", { name: sluggo.name }) }));
      await userEvent.click(await within(document.body).findByRole("menuitem", { name: t("groups-role-admin") }));
      await userEvent.click(canvas.getByRole("button", { name: t("apps-knock-approve-as", { role: t("groups-role-admin") }) }));
      await expect(act).toHaveBeenCalledWith("knock", "approve", "admin");
    },
  },
  "access outcome": {
    caption: "an access outcome opens the app with your new access.",
    args: { flow: { kind: "knock-outcome", id: "record-club", summary: { key: "inbox-notification-access-outcome" } } },
    check: async (canvas, t) => { await expect(canvas.getByText(t("apps-access-member"))).toBeVisible(); },
  },
  "security alert": {
    caption: "a security alert opens the security settings.",
    args: { flow: { kind: "security", summary: { key: "inbox-notification-security" }, heading: "settings-hub-security" } },
    check: async canvas => { await expect(canvas.getByText("nancy laptop")).toBeVisible(); },
  },
  "request failed": {
    caption: "a failed request opens the outgoing list where it can be retried.",
    args: { flow: { kind: "request-failed", summary: { key: "inbox-notification-request-failed" }, heading: "inbox-filter-outgoing" } },
    check: async (canvas, t, act) => {
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-outbox-retry") }));
      await expect(act).toHaveBeenCalledWith("request-failed", "retry");
      await expect(canvas.getByText(t("inbox-outbox-attempts", { count: 9 }), { exact: false })).toBeVisible();
    },
  },
  "existing device": {
    caption: "a link request on an existing device shows the code and offer, then compares words.",
    args: { flow: { kind: "device-link", summary: { key: "inbox-notification-device-link" }, heading: "devices-link-existing" } },
    check: async (canvas, t, act) => {
      await expect(canvas.getByText(code)).toBeVisible();
      await expect(canvas.getByRole("timer")).toBeVisible();
      await expect(await canvas.findByRole("img", { name: t("devices-link-offer-qr") })).toHaveAttribute("src", expect.stringMatching(/^data:image\/png/));
      await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words") }));
      await confirmLink(canvas, t, act);
    },
  },
  "new device": {
    caption: "a new device goes straight to comparing words.",
    args: { flow: { kind: "device-link", summary: { key: "inbox-notification-device-compare" }, heading: "devices-link-existing", newDevice: true } },
    check: confirmLink,
  },
  "request outcome": { caption: "a request outcome opens the inbox row.", args: { flow: { kind: "request-outcome", summary: { key: "inbox-notification-request-outcome" }, heading: "panel-inbox" } } },
  "someone joined": {
    caption: "someone joined an app nancy runs, through her invite; the notice opens the app, where the new member and the used invite show.",
    args: { flow: { kind: "admin-event", id: "record-club", summary: { key: "inbox-notification-member-joined", values: { name: sluggo.name, app, role: "viewer" } } } },
    check: async (canvas, t) => {
      await userEvent.click(canvas.getByRole("button", { name: new RegExp(t("apps-members")) }));
      await expect(canvas.getByText(sluggo.name)).toBeVisible();
    },
  },
  "added to an app": {
    caption: "an admin added nancy to an app without a knock; one informational row, read like any other.",
    args: { flow: { kind: "app-added", summary: { key: "inbox-notification-app-added", values: { name: sluggo.name, app } }, heading: "panel-inbox" } },
    check: async (canvas, t, act) => {
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-notification-app-added", { name: sluggo.name, app }) }));
      await expect(act).toHaveBeenCalledWith("app-added", "open");
    },
  },
  "app notification": { caption: "an app notification opens the inbox row.", args: { flow: { kind: "app:club/update", summary: { key: "inbox-notification-app" }, heading: "panel-inbox" } } },
  "system notification": { caption: "a system notification opens the inbox row.", args: { flow: { kind: "system", summary: { key: "inbox-notification-system" }, heading: "panel-inbox" } } },
} satisfies Record<string, State>;

const meta = {
  title: "Scenarios/Notifications/Flows",
  args: { act: fn(), flow: states["friend request"].args.flow },
  parameters: { docs: { description: { component: "a fake app notification sink opens the real panel on a controlled route. no live delivery or device link occurs." } } },
  render: args => <NotificationFlow {...args} />,
} satisfies Meta<Args>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const States: Story = {
  ...statesStory(states, (args: Args) => <NotificationFlow {...args} />),
  play: autoplay(async ({ canvasElement, globals, args }) => {
    const t = storyTranslator(globals.locale);
    for (const [name, state] of Object.entries<State>(states)) {
      const flow = state.args.flow;
      const canvas = inState(canvasElement, name);
      await expect(canvas.queryByRole("tab")).toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-notification-open") }));
      await expect(await canvas.findByRole("heading", { name: flow.heading ? t(flow.heading) : app })).toBeVisible();
      if (flow.heading === "panel-inbox" && flow.summary.values === undefined) {
        await userEvent.click(canvas.getByRole("button", { name: t(flow.summary.key) }));
        await expect(args.act).toHaveBeenCalledWith(idOf(flow), "open");
      }
      await state.check?.(canvas, t, args.act);
    }
  }),
};
