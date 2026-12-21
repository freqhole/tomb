import { For, Match, Show, Switch } from "solid-js";
import type { IdentityMoveView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";

export function IdentityMove(props: { model: IdentityMoveView; onDecision: (decision: "accept" | "decline") => void }) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("devices-move-region")}>
      <h2>{t("devices-link-existing")}</h2>
      <p>{t("devices-move-summary", { from: props.model.from, to: props.model.to })}</p>
      <div>
        <h3>{t("devices-move-automatic")}</h3>
        <ul><For each={props.model.moves}>{item => <li>{item}</li>}</For></ul>
      </div>
      <Show when={props.model.asksAdmin.length}>
        <div class="hx-flow-notice">
          <h3>{t("devices-move-admin")}</h3>
          <p>{t("devices-move-admin-detail")}</p>
          <ul><For each={props.model.asksAdmin}>{item => <li>{item}</li>}</For></ul>
        </div>
      </Show>
      <Switch>
        <Match when={props.model.status === "review"}>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onDecision("accept")}>
              {t(props.model.side === "source" ? "devices-move-request" : "devices-move-accept")}
            </button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("decline")}>{t("devices-move-decline")}</button>
          </div>
        </Match>
        <Match when={props.model.status === "waiting"}>
          <p role="status">{t(`devices-move-waiting-${props.model.side}`)}</p>
        </Match>
        <Match when={props.model.status === "linked"}><p role="status">{t("devices-move-linked")}</p></Match>
        <Match when={props.model.status === "declined"}><p role="status">{t("devices-move-declined")}</p></Match>
      </Switch>
    </section>
  );
}
