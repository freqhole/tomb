import { Match, Switch } from "solid-js";
import type { ComponentProps } from "solid-js";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { AppDetail } from "../apps/app-detail.jsx";
import { AppKnockCard } from "../apps/app-knock-card.jsx";
import { findApp } from "../apps/app-directory.js";
import { AppConsent } from "../consent/app-consent.jsx";
import type { ConsentRequestView } from "../../../panel/view-models/consent.js";
import { DeviceLink } from "../devices/device-link.jsx";
import { SecurityDevicesSection } from "../devices/security-devices.jsx";
import { createHostBack, HostBackProvider } from "../shared/host-back.jsx";
import { GroupInvitations } from "../groups/group-invitations.jsx";
import { useT } from "../i18n/context.jsx";
import { InboxList, type InboxListProps, type InboxRowView } from "../inbox/inbox-list.jsx";
import { createShareDismissal, ShareRow, ShareUndoToast, type ShareListProps } from "../inbox/share-list.jsx";
import type { AppDirectory } from "../apps/app-directory.js";
import { Screen } from "../patterns/screen/index.jsx";
import { EmptyState } from "../shared/empty-state.jsx";
import type { SocialPanelRoute } from "./route.js";

/** finds a pending app connect request and answers it. */
export interface ConsentAnswers {
  request(id: string): ConsentRequestView | undefined;
  answer(id: string, decision: "granted" | "read-only" | "declined"): void;
}

export interface PanelDestinations {
  inbox?: Omit<InboxListProps, "entry" | "onBack"> & { getEntry(id: string): InboxRowView | undefined };
  /** an access request opens the same card the app's own requests list shows. */
  knockRequest?: (id: string) => ComponentProps<typeof AppKnockCard> | undefined;
  deviceLink?: (id: string) => ComponentProps<typeof DeviceLink> | undefined;
}

export function PanelDestination(props: {
  panel: PanelDestinations & {
    appDirectory?: AppDirectory;
    shares?: ShareListProps;
    security?: ComponentProps<typeof SecurityDevicesSection>;
  };
  target: NonNullable<SocialPanelRoute["screens"]>[number];
  invites: PeerGroupsSnapshot["invites"];
  friends?: readonly FriendView[];
  friendIdentity?: (friend: FriendView) => string | undefined;
  groups?: PeerGroups;
  consent?: ConsentAnswers;
  self: { id: string; name: string };
  onBack: () => void;
}) {
  const t = useT();
  const screen = () => props.target.screen;
  const id = () => props.target.id;
  const inbox = () => props.panel.inbox;
  const entry = () => inbox()?.getEntry(id());
  const invitation = () => props.invites.filter(invite => invite.id === id());
  const app = () => findApp(props.panel.appDirectory, id());
  const share = () => props.panel.shares?.shares.find(item => item.id === id());
  const dismissal = createShareDismissal({
    get onAction() { return props.panel.shares?.onAction; },
    get undoMs() { return props.panel.shares?.undoMs; },
  });
  const knock = () => props.panel.knockRequest?.(id());
  const link = () => props.panel.deviceLink?.(id());
  const nested = createHostBack();
  return <Switch fallback={<Screen title={t("panel-inbox")} onBack={props.onBack}>
    <EmptyState title={t("inbox-target-unavailable")} />
  </Screen>}>
    <Match when={screen() === "app" && app()}>{view => <AppDetail app={view()} actions={props.panel.appDirectory}
      selfId={props.self.id} username={props.self.name} friends={props.friends} friendIdentity={props.friendIdentity} onBack={props.onBack} />}</Match>
    <Match when={screen() === "group-invite" && props.groups && invitation().length > 0}>
      <Screen title={t("groups-invitations")} onBack={props.onBack}>
        <GroupInvitations invitations={invitation()} groups={props.groups!} />
      </Screen>
    </Match>
    <Match when={screen() === "share" && share()}>{item => <Screen title={t("inbox-shares")} onBack={props.onBack}>
      <ShareRow share={item()} dismissal={dismissal} canOpen={!!props.panel.shares?.onAction} />
      <ShareUndoToast dismissal={dismissal} />
    </Screen>}</Match>
    <Match when={screen() === "access-request" && knock()}>{request => <Screen title={t("apps-requests")} onBack={props.onBack}>
      <AppKnockCard {...request()} />
    </Screen>}</Match>
    <Match when={screen() === "security" && props.panel.security}>{security => <Screen title={t("settings-hub-security")}
      backLabel={nested.step()?.label} onBack={() => nested.step()?.run() ?? props.onBack()}>
      <HostBackProvider value={nested.registry}><SecurityDevicesSection {...security()} /></HostBackProvider>
    </Screen>}</Match>
    <Match when={screen() === "app-consent" && props.consent?.request(id())}>{request => <Screen title={t("consent-connected-apps")} onBack={props.onBack}>
      <AppConsent request={{ ...request(), expires: request().expires || t("consent-never") }} onDecision={decision => props.consent!.answer(id(), decision)} />
    </Screen>}</Match>
    <Match when={screen() === "device-link" && link()}>{device => <Screen title={t("devices-link-device")} onBack={props.onBack}>
      <DeviceLink {...device()} />
    </Screen>}</Match>
    <Match when={(screen() === "request" || screen() === "outgoing" || screen() === "entry") && entry()}>{row =>
      <InboxList {...inbox()!} entry={row()} onBack={props.onBack} />
    }</Match>
  </Switch>;
}
