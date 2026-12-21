import { Show } from "solid-js";
import type { MembershipCredentialView } from "../../../panel/view-models/groups.js";
import { useT } from "../i18n/context.jsx";

export function MembershipCredential(props: { model: MembershipCredentialView; onRenew: () => void }) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("groups-credential")}>
      <h2>{t("groups-credential")}</h2>
      <dl class="hx-flow__facts">
        <dt>{t("groups-name")}</dt><dd>{props.model.group.name}</dd>
        <dt>{t("groups-role")}</dt><dd>{t(`groups-role-${props.model.group.role}`)}</dd>
        <dt>{t("groups-issued-by")}</dt><dd>{props.model.issuer}</dd>
        <dt>{t("groups-expires")}</dt><dd><time dateTime={props.model.expires.dateTime}>{props.model.expires.label}</time></dd>
      </dl>
      <p role="status">{t(`groups-credential-${props.model.status}`)}</p>
      <Show when={props.model.status !== "revoked"}>
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--secondary" onClick={props.onRenew}>{t("groups-renew")}</button></div>
      </Show>
    </section>
  );
}
