import type { PeerSnapshot } from "../../../peer/api.js";
import type { PeerGroups } from "../../../peer/groups.js";
import { knockTime, type AppDirectory } from "../apps/app-directory.js";
import { AppKnockCard } from "../apps/app-knock-card.jsx";
import { GroupInvitations } from "../groups/group-invitations.jsx";
import { useT } from "../i18n/context.jsx";
import { createShareDismissal, ShareRow, ShareUndoToast, type ShareItem, type ShareListProps } from "../inbox/share-list.jsx";
import { RequestList, type RequestListExtra, type RequestListProps } from "../requests/request-list.jsx";

const shareTime = (share: ShareItem) => {
  if (share.receivedAt === undefined) return undefined;
  const at = typeof share.receivedAt === "number" ? share.receivedAt : Date.parse(share.receivedAt);
  return Number.isNaN(at) ? undefined : at;
};

/** requests, group invitations, shares and access requests to apps this person administers in one list. */
export function InboxTab(props: {
  snapshot: Pick<PeerSnapshot, "requests" | "groups">;
  groups?: PeerGroups;
  shares?: ShareListProps;
  apps?: AppDirectory;
  actions?: RequestListProps["actions"];
  onAction?: RequestListProps["onAction"];
}) {
  const t = useT();
  const dismissal = createShareDismissal({
    get onAction() { return props.shares?.onAction; },
    get undoMs() { return props.shares?.undoMs; },
  });
  const extras = (): RequestListExtra[] => {
    const groups = props.groups;
    return [
      ...groups ? [{
        kind: "invitations",
        label: t("groups-invitations"),
        entries: props.snapshot.groups.invites.map(invitation => ({
          id: invitation.id,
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
          render: () => <AppKnockCard app={app.name} knock={knock}
            onDecision={props.apps?.onKnockDecision && (decision => props.apps?.onKnockDecision?.(app.id, knock.id, decision))} />,
        }))),
      }] : [],
    ];
  };
  return <>
    <RequestList model={props.snapshot.requests} actions={props.actions} onAction={props.onAction} extras={extras()} />
    <ShareUndoToast dismissal={dismissal} />
  </>;
}
