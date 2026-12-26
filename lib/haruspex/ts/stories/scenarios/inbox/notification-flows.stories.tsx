import { createRemotePeer } from "@freqhole/haruspex/peer";
import {
  Button, SocialPanel, Toast, memorySource, navigate, useT,
  type AccessApprovalView, type DeviceLinkView, type InboxRowView,
  type SocialPanelProps, type SocialPanelRoute,
} from "@freqhole/haruspex/solid/ui";
import { castKey } from "@freqhole/haruspex/testing";
import { createMemo, createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";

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
const { nancy, sluggo } = people;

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
  const [role, setRole] = createSignal<AccessApprovalView["role"]>("member");
  const [lifetime, setLifetime] = createSignal<AccessApprovalView["lifetime"]>({ kind: "never" });
  const [decision, setDecision] = createSignal<AccessApprovalView["decision"]>("pending");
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
        inbox={inbox} appDirectory={{ apps: [{ id, name: app, access: flow.kind === "knock" ? "admin" : "member" }] }}
      shares={{ shares: [{ id, title: mix, kind: "share", safe: true, action: "open" }], onAction: props.act }}
      security={{ devices: [{ id: "laptop", name: "nancy laptop", current: true, active: true, kind: "this-device" }],
        onLinkDevice: noop, onRename: noop, onReplaceKey: noop, onRemove: noop, onLostOrStolen: noop, onAddSecurityKey: noop }}
      accessApproval={key => key === id ? {
        request: { person: sluggo, resource: app, message: "", decision: decision(), role: role(), roles: ["member", "admin"], lifetime: lifetime() },
        onRoleChange: setRole, onLifetimeChange: setLifetime,
        onDecision: (...[next, selected]) => { props.act(id, next, selected); setDecision(next); },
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

const meta = {
  title: "Scenarios/Notification flows",
  args: { act: fn() },
  parameters: { docs: { description: { component: "A fake app notification sink opens the real panel on a controlled route. No live delivery or device link occurs." } } },
  render: args => <NotificationFlow {...args} />,
} satisfies Meta<Args>;
export default meta;
type Story = StoryObj<typeof meta>;

function scenario(flow: Flow, check?: (canvas: ReturnType<typeof within>, t: ReturnType<typeof useT>, act: Args["act"]) => Promise<void>): Story {
  return {
    args: { flow },
    play: async ({ canvasElement, globals, args }) => {
      const canvas = within(canvasElement);
      const t = storyTranslator(globals.locale);
      await expect(canvas.queryByRole("tab")).toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: t("inbox-notification-open") }));
      await expect(await canvas.findByRole("heading", { name: flow.heading ? t(flow.heading) : app })).toBeVisible();
      if (flow.heading === "panel-inbox" && flow.summary.values === undefined) {
        await userEvent.click(canvas.getByRole("button", { name: t(flow.summary.key) }));
        await expect(args.act).toHaveBeenCalledWith(idOf(flow), "open");
      }
      await check?.(canvas, t, args.act);
    },
  };
}

export const FriendRequest = scenario({ kind: "friend-request", summary: { key: "inbox-summary-friend" }, heading: "inbox-review-request" },
  async (canvas, t) => {
    await expect(canvas.getByRole("button", { name: t("requests-action-accept") })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("primitives-back") }));
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-summary-friend") }));
    await expect(canvas.getByRole("heading", { name: t("inbox-review-request") })).toBeVisible();
  });
export const GroupInvite = scenario({ kind: "group-invite", summary: { key: "inbox-summary-group" }, heading: "groups-invitations" },
  async (canvas, t, act) => {
    await expect(canvas.getByText(group)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("groups-invitation-accept") }));
    await expect(act).toHaveBeenCalledWith("group-invite", "accept");
  });
export const Share = scenario({ kind: "share", summary: { key: "inbox-summary-share", values: { title: mix } }, heading: "inbox-shares" },
  async (canvas, t, act) => {
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-share-open", { title: mix }) }));
    await expect(act).toHaveBeenCalledWith("share", "open");
  });
export const AccessRequest = scenario({ kind: "knock", summary: { key: "inbox-notification-access-request" }, heading: "apps-requests" },
  async (canvas, t, act) => {
    await userEvent.click(canvas.getByRole("radio", { name: t("groups-role-admin") }));
    await userEvent.click(canvas.getByRole("button", { name: t("groups-approve") }));
    await expect(act).toHaveBeenCalledWith("knock", "approved", "admin");
  });
export const AccessOutcome = scenario({ kind: "knock-outcome", id: "record-club", summary: { key: "inbox-notification-access-outcome" } },
  async (canvas, t) => { await expect(canvas.getByText(t("apps-access-member"))).toBeVisible(); });
export const SecurityAlert = scenario({ kind: "security", summary: { key: "inbox-notification-security" }, heading: "settings-hub-security" },
  async canvas => { await expect(canvas.getByText("nancy laptop")).toBeVisible(); });
export const RequestFailed = scenario({ kind: "request-failed", summary: { key: "inbox-notification-request-failed" }, heading: "inbox-filter-outgoing" },
  async (canvas, t, act) => {
    await userEvent.click(canvas.getByRole("button", { name: t("inbox-outbox-retry") }));
    await expect(act).toHaveBeenCalledWith("request-failed", "retry");
    await expect(canvas.getByText(t("inbox-outbox-attempts", { count: 9 }), { exact: false })).toBeVisible();
  });
const confirmLink: NonNullable<Parameters<typeof scenario>[1]> = async (canvas, t, act) => {
  await expect(canvas.getByText(words.join(" "))).toBeVisible();
  await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words-match") }));
  await expect(act).toHaveBeenCalledWith("device-link", "confirm", true);
  await expect(canvas.getByText(t("devices-link-approved"))).toBeVisible();
};
export const ExistingDevice = scenario({ kind: "device-link", summary: { key: "inbox-notification-device-link" }, heading: "devices-link-existing" },
  async (canvas, t, act) => {
    await expect(canvas.getByText(code)).toBeVisible();
    await expect(canvas.getByRole("timer")).toBeVisible();
    await expect(await canvas.findByRole("img", { name: t("devices-link-offer-qr") })).toHaveAttribute("src", expect.stringMatching(/^data:image\/png/));
    await userEvent.click(canvas.getByRole("button", { name: t("devices-link-words") }));
    await confirmLink(canvas, t, act);
  });
export const NewDevice = scenario({ kind: "device-link", summary: { key: "inbox-notification-device-compare" }, heading: "devices-link-existing", newDevice: true }, confirmLink);
export const RequestOutcome = scenario({ kind: "request-outcome", summary: { key: "inbox-notification-request-outcome" }, heading: "panel-inbox" });
export const AdminEvent = scenario({ kind: "admin-event", summary: { key: "inbox-notification-admin-event" }, heading: "panel-inbox" });
export const AppNotification = scenario({ kind: "app:club/update", summary: { key: "inbox-notification-app" }, heading: "panel-inbox" });
export const SystemNotification = scenario({ kind: "system", summary: { key: "inbox-notification-system" }, heading: "panel-inbox" });
