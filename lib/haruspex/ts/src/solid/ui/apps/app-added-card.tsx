import { Show, useContext } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { Button } from "../primitives/index.js";
import { RequestCardSide } from "../requests/request-card.jsx";
import { addedTime, type AppAddedView } from "./app-directory.js";

/** an admin let this person into an app without a request; the app's detail holds its relay choice. */
export function AppAddedCard(props: { app: string; added: AppAddedView; onOpen?: () => void }) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  return (
    <article class="hx-request-card hx-app-knock" aria-label={t("apps-added", { name: props.added.by.name, app: props.app })}>
      <header class="hx-request-card__header">
        <PersonRow person={props.added.by} profileRef={Boolean(profiles)} />
        <RequestCardSide at={addedTime(props.added)} />
      </header>
      <p class="hx-request-card__detail">{t("apps-added", { name: props.added.by.name, app: props.app })}</p>
      <Show when={props.onOpen}>{open => (
        <div class="hx-actions">
          <Button variant="primary" onClick={() => open()()}>{t("apps-open", { app: props.app })}</Button>
        </div>
      )}</Show>
    </article>
  );
}
