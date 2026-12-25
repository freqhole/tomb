import { Show, useContext } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { Button } from "../primitives/index.js";
import { RequestCardSide } from "../requests/request-card.jsx";
import { knockTime, type AppKnockDecision, type AppKnockView } from "./app-directory.js";

/** someone asking to get into an app, for the app's admins to approve, decline or ignore. */
export function AppKnockCard(props: { app: string; knock: AppKnockView; onDecision?: (decision: AppKnockDecision) => void }) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  return (
    <article class="hx-request-card hx-app-knock" aria-label={t("apps-knock-card", { name: props.knock.person.name, app: props.app })}>
      <header class="hx-request-card__header">
        <PersonRow person={props.knock.person} profileRef={Boolean(profiles)} />
        <RequestCardSide at={knockTime(props.knock)} />
      </header>
      <p class="hx-request-card__detail">{t("apps-knock-wants", { app: props.app })}</p>
      <Show when={props.knock.message}><blockquote class="hx-quote">{props.knock.message}</blockquote></Show>
      <Show when={props.onDecision}>{decide => (
        <div class="hx-actions">
          <Button variant="secondary" onClick={() => decide()("decline")}>{t("apps-knock-decline")}</Button>
          <Button variant="ghost" onClick={() => decide()("ignore")}>{t("apps-knock-ignore")}</Button>
          <Button variant="primary" onClick={() => decide()("approve")}>{t("apps-knock-approve")}</Button>
        </div>
      )}</Show>
    </article>
  );
}
