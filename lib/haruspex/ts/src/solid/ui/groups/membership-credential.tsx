import { Show } from "solid-js";
import type { MembershipCredentialView } from "../../../panel/view-models/groups.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";

export function MembershipCredential(props: { model: MembershipCredentialView; onRenew: () => void }) {
  const t = useT();
  const date = useDateFormatter();
  const caption = () => {
    const lifetime = props.model.lifetime;
    if (!lifetime) return t("groups-credential-away-default");
    return lifetime.kind === "never"
      ? t("groups-credential-no-lapse")
      : t("groups-credential-away-days", { days: lifetime.days });
  };
  return (
    <section class="hx-flow" aria-label={t("groups-credential")}>
      <h2>{t("groups-credential")}</h2>
      <dl class="hx-flow__facts">
        <dt>{t("groups-name")}</dt><dd>{props.model.group.name}</dd>
        <dt>{t("groups-role")}</dt><dd>{t(`groups-role-${props.model.group.role}`)}</dd>
        <dt>{t("groups-issued-by")}</dt><dd>{props.model.issuer}</dd>
        <dt>{t("groups-credential-lifetime")}</dt><dd>{caption()}</dd>
        <Show when={props.model.lifetime?.kind !== "never" && props.model.expires}>{expires => (
          <><dt>{t("groups-expires")}</dt><dd><time dateTime={expires().dateTime}>{date(expires().dateTime) || expires().label}</time></dd></>
        )}</Show>
      </dl>
      <p role="status">{t(`groups-credential-${props.model.status}`)}</p>
      <Show when={props.model.status !== "revoked" && props.model.lifetime?.kind !== "never"}>
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--secondary" onClick={props.onRenew}>{t("groups-renew")}</button></div>
      </Show>
    </section>
  );
}
