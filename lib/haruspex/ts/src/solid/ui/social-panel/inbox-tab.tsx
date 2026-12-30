import { Show } from "solid-js";
import type { PeerSnapshot } from "../../../peer/api.js";
import type { PeerGroups } from "../../../peer/groups.js";
import { addedTime, knockTime, memberRoles, type AppDirectory } from "../apps/app-directory.js";
import { AppAddedCard } from "../apps/app-added-card.jsx";
import { AppKnockCard } from "../apps/app-knock-card.jsx";
import { AppConsent } from "../consent/app-consent.jsx";
import type { ConsentAnswers } from "./destination.jsx";
import { GroupInvitations } from "../groups/group-invitations.jsx";
import { useT } from "../i18n/context.jsx";
import { createShareDismissal, MarkAllRead, ShareRow, ShareUndoToast, type ShareItem, type ShareListProps } from "../inbox/share-list.jsx";
import { RequestList, type RequestListExtra, type RequestListProps } from "../requests/request-list.jsx";
import { LimitNotice } from "../shared/limit-notice.jsx";

const shareTime = (share: ShareItem) => {
  if (share.receivedAt === undefined) return undefined;
  const at = typeof share.receivedAt === "number" ? share.receivedAt : Date.parse(share.receivedAt);
  return Number.isNaN(at) ? undefined : at;
};

/** requests, group invitations, shares and access requests to apps this person administers in one list. */
export function InboxTab(props: {
  snapshot: Pick<PeerSnapshot, "requests" | "groups" | "limits" | "access">;
  consent?: ConsentAnswers;
  groups?: PeerGroups;
  shares?: ShareListProps;
  apps?: AppDirectory;
  /** opens an app's detail from a notice that someone added you to it. */
  onOpenApp?: (id: string) => void;
  actions?: RequestListProps["actions"];
  onAction?: RequestListProps["onAction"];
  /** something other than a share is still waiting and has not been marked read. */
  unseen?: boolean;
  /** marks the waiting requests, invitations and knocks as read; they keep their actions in the list. */
  onMarkAllSeen?: () => void;
}) {
  const t = useT();
  const dismissal = createShareDismissal({
    get onAction() { return props.shares?.onAction; },
    get undoMs() { return props.shares?.undoMs; },
  });
  const unreadShares = () => Boolean(props.shares?.onMarkAllRead &&
    props.shares.shares.some(share => share.unread && !dismissal.hidden().has(share.id)));
  const markAllRead = () => {
    if (unreadShares()) props.shares?.onMarkAllRead?.();
    props.onMarkAllSeen?.();
  };
  const extras = (): RequestListExtra[] => {
    const groups = props.groups;
    return [
      ...groups ? [{
        kind: "invitations",
        label: t("groups-invitations"),
        entries: props.snapshot.groups.invites.map(invitation => ({
          id: invitation.id,
          at: invitation.receivedAt,
          text: [invitation.group.name, invitation.group.owner.name].join(" "),
          render: () => <GroupInvitations invitations={[invitation]} groups={groups} />,
        })),
      }] : [],
      {
        kind: "shares",
        label: t("inbox-shares"),
        entries: (props.shares?.shares ?? []).filter(share => !dismissal.hidden().has(share.id)).map(share => ({
          id: share.id,
          at: shareTime(share),
          text: [share.title, share.subtitle, share.app].filter(Boolean).join(" "),
          app: share.app,
          render: () => <ShareRow share={share} dismissal={dismissal} canOpen={!!props.shares?.onAction} />,
        })),
      },
      ...props.apps?.apps.some(app => app.access === "admin") ? [{
        kind: "access",
        label: t("inbox-access-requests"),
        entries: props.apps.apps.filter(app => app.access === "admin").flatMap(app => (app.knocks ?? []).map(knock => ({
          id: `${app.id}:${knock.id}`,
          at: knockTime(knock),
          text: [knock.person.name, app.name, knock.message].filter(Boolean).join(" "),
          app: app.name,
          render: () => {
            const actions = () => props.apps?.requestActionsFor ? props.apps.requestActionsFor(app.id) : props.apps;
            return <AppKnockCard app={app.name} knock={knock} roles={[...memberRoles(app.roles)].reverse()} lifetime={actions()?.canSetLifetime}
              onDecision={actions()?.onKnockDecision && ((...decision) => actions()?.onKnockDecision?.(app.id, knock.id, ...decision))} />;
          },
        }))),
      }] : [],
      ...props.consent && props.snapshot.access?.consent.length ? [{
        kind: "connect",
        label: t("inbox-app-consents"),
        entries: props.snapshot.access.consent.map(request => ({
          id: `consent:${request.id}`,
          text: [request.app, request.reason].join(" "),
          app: request.app,
          render: () => <AppConsent request={{ ...request, expires: request.expires || t("consent-never") }}
            onDecision={decision => props.consent?.answer(request.id, decision)} />,
        })),
      }] : [],
      ...props.apps?.apps.some(app => app.added) ? [{
        kind: "added",
        label: t("inbox-apps-added"),
        entries: props.apps.apps.flatMap(app => app.added && app.access !== "none" ? [{
          id: `added:${app.id}`,
          at: addedTime(app.added),
          text: [app.added.by.name, app.name].join(" "),
          app: app.name,
          render: () => <AppAddedCard app={app.name} added={app.added!}
            onOpen={props.onOpenApp && (() => props.onOpenApp?.(app.id))} />,
        }] : []),
      }] : [],
    ];
  };
  return <>
    <LimitNotice limit="pendingRequests" limits={props.snapshot.limits} />
    <LimitNotice limit="friends" limits={props.snapshot.requests.pendingCount ? props.snapshot.limits : undefined} />
    <Show when={props.snapshot.groups.invites.length}>
      <LimitNotice limit="groups" limits={props.snapshot.limits} />
      <LimitNotice limit="pendingInvites" limits={props.snapshot.limits} />
    </Show>
    <RequestList model={props.snapshot.requests} actions={props.actions} onAction={props.onAction} extras={extras()}
      searchAction={unreadShares() || props.unseen && props.onMarkAllSeen ? <MarkAllRead onClick={markAllRead} /> : undefined} />
    <ShareUndoToast dismissal={dismissal} />
  </>;
}
