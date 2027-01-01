import { createSignal, Show, useContext } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { Button } from "../primitives/index.js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import { LifetimeChoice, lifetimeError } from "../policy/lifetime-choice.jsx";
import { Emphasis } from "../shared/emphasis.jsx";
import { ApproveAs } from "../requests/approve-as.jsx";
import { MutualFriends, RequestCardSide } from "../requests/request-card.jsx";
import { knockTime, type AppKnockDecision, type AppKnockView, type AppRole } from "./app-directory.js";

export interface AppKnockCardProps {
  app: string;
  knock: AppKnockView;
  /** the roles an approval can grant (the whole ladder, admin included), least privileged first; the first is preselected. */
  roles?: readonly AppRole[];
  /** offer an absolute end date for an approval; needs a host that enforces it. */
  lifetime?: boolean;
  /** `role` is set when approving with `roles`; `lifetime` only with `lifetime`. */
  onDecision?: (decision: AppKnockDecision, role?: AppRole, lifetime?: GrantLifetime) => void;
}

/** someone asking to get into an app, for the app's admins to approve, decline or ignore. */
export function AppKnockCard(props: AppKnockCardProps) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  const [picked, setPicked] = createSignal<AppRole>();
  const role = () => picked() ?? props.roles?.[0];
  const [lifetime, setLifetime] = createSignal<GrantLifetime>({ kind: "never" });
  return (
    <article class="hx-request-card hx-app-knock" aria-label={t("apps-knock-card", { name: props.knock.person.name, app: props.app })}>
      <header class="hx-request-card__header">
        <PersonRow person={props.knock.person} profileRef={Boolean(profiles)} />
        <RequestCardSide at={knockTime(props.knock)} />
      </header>
      <p class="hx-request-card__detail"><Emphasis text={app => t("apps-knock-wants", { app })} value={props.app} /></p>
      <Show when={props.knock.message}><blockquote class="hx-quote">{props.knock.message}</blockquote></Show>
      <Show when={props.knock.trust && (props.knock.trust.friend || props.knock.trust.mutualFriends?.length
        || props.knock.trust.apps?.length || props.knock.trust.newIdentity || props.knock.trust.limited) ? props.knock.trust : undefined}>{trust => <div class="hx-request-card__context" role="note" aria-label={t("requests-card-context")}>
        <Show when={trust().limited}>{limited => <p class="hx-request-card__detail">{t(limited().otherApp ? "apps-knock-coadmin-other-app" : "apps-knock-coadmin-new")}</p>}</Show>
        <Show when={trust().friend}><p class="hx-request-card__detail">{t("apps-knock-friend")}</p></Show>
        <Show when={trust().mutualFriends?.length ? trust().mutualFriends : undefined}>{names => <MutualFriends names={names()} />}</Show>
        <Show when={trust().apps?.join(", ")}>{apps => <p class="hx-request-card__detail">{t("apps-knock-other-apps", { apps: apps() })}</p>}</Show>
        <Show when={trust().newIdentity && !trust().friend && !trust().mutualFriends?.length && !trust().apps?.length}>
          <p class="hx-request-card__detail">{t("apps-knock-new")}</p>
        </Show>
      </div>}</Show>
      <Show when={props.onDecision}>{decide => (
        <>
          <Show when={props.lifetime}><LifetimeChoice value={lifetime()} onChange={setLifetime} kinds={["never", "until"]} /></Show>
          <div class="hx-app-knock__actions">
            <Button variant="secondary" onClick={() => decide()("decline")}>{t("apps-knock-decline")}</Button>
            <Button variant="ghost" onClick={() => decide()("ignore")}>{t("apps-knock-ignore")}</Button>
            <ApproveAs roles={props.roles ?? []} role={role()} onRoleChange={setPicked} name={props.knock.person.name}
              disabled={props.lifetime && !!lifetimeError(lifetime())}
              onApprove={() => props.lifetime ? decide()("approve", role(), lifetime()) : role() ? decide()("approve", role()) : decide()("approve")} />
          </div>
        </>
      )}</Show>
    </article>
  );
}
