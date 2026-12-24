import { For, Show } from "solid-js";
import type { ConnectedAppView, ConsentRequestView } from "../../../panel/view-models/consent.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { EmptyState } from "../shared/empty-state.jsx";

function Scopes(props: { read: readonly string[]; write: readonly string[]; expires: string }) {
  const t = useT();
  const date = useDateFormatter();
  const scopes = (list: readonly string[]) => list.join(", ") || t("consent-nothing");
  return (
    <>
      <p>{t("consent-read", { scopes: scopes(props.read) })}</p>
      <p>{t("consent-change", { scopes: scopes(props.write) })}</p>
      <p class="hx-flow__detail">{t("consent-expires", { when: date(props.expires) || props.expires })}</p>
    </>
  );
}

export function AppConsent(props: {
  request: ConsentRequestView;
  onDecision: (decision: "granted" | "read-only" | "declined") => void;
}) {
  const t = useT();
  const outcome = () => {
    const status = props.request.status;
    return status === "pending" ? undefined : t(`consent-outcome-${status}`);
  };
  return (
    <section class="hx-flow" aria-label={t("consent-region")}>
      <h2>{t("consent-asking", { app: props.request.app })}</h2>
      <p>{props.request.reason}</p>
      <Scopes read={props.request.read} write={props.request.write} expires={props.request.expires} />
      <Show when={props.request.status === "pending"} fallback={<p role="status">{outcome()}</p>}>
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--primary" onClick={() => props.onDecision("granted")}>{t("consent-grant")}</button>
          <Show when={props.request.read.length && props.request.write.length}>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("read-only")}>{t("consent-read-only")}</button>
          </Show>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("declined")}>{t("consent-decline")}</button>
        </div>
      </Show>
    </section>
  );
}

export function ConnectedApps(props: { apps: readonly ConnectedAppView[]; onRevoke: (id: string) => void }) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("consent-connected-apps")}>
      <h2>{t("consent-connected-apps")}</h2>
      <Show when={props.apps.length} fallback={<EmptyState title={t("consent-no-apps")} detail={t("consent-no-apps-detail")} />}>
        <ul class="hx-flow__list">
          <For each={props.apps}>{app => (
            <li class="hx-flow__row">
              <div>
                <strong>{app.app}</strong>
                <Scopes read={app.read} write={app.write} expires={app.expires} />
              </div>
              <button type="button" class="hx-button hx-button--danger" aria-label={t("consent-revoke-app", { app: app.app })} onClick={() => props.onRevoke(app.id)}>{t("consent-revoke")}</button>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}
