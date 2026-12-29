import { Show } from "solid-js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import type { AccessApprovalView } from "../../../panel/view-models/groups.js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { LifetimeChoice, lifetimeError, lifetimeLabel } from "../policy/lifetime-choice.jsx";
import { ApproveAs } from "../requests/approve-as.jsx";

export function AccessApproval(props: {
  request: AccessApprovalView;
  onRoleChange: (role: AccessApprovalView["role"]) => void;
  onLifetimeChange: (value: GrantLifetime) => void;
  onDecision: (...decision: ["approved", AccessApprovalView["role"], GrantLifetime] | ["denied", AccessApprovalView["role"]]) => void;
}) {
  const t = useT();
  // groups do not have roles to pick yet, so a group's request is a plain approve.
  const group = () => props.request.scope === "group";
  const outcome = () => {
    switch (props.request.decision) {
      case "approved": return <>{t("groups-approved-as", { role: t(`groups-role-${props.request.role}`) })}<br />{lifetimeLabel(t, props.request.lifetime)}</>;
      case "denied": return t("groups-request-denied");
      case "expired": return t("groups-request-expired");
    }
  };
  return (
    <article class="hx-flow hx-access-approval" aria-label={t(props.request.scope === "group" ? "groups-join-approval" : "groups-access-approval")}>
      <h3>{t(props.request.scope === "group" ? "groups-join-request-for" : "groups-request-for", { resource: props.request.resource })}</h3>
      <PersonRow person={props.request.person} />
      <Show when={props.request.message}><blockquote class="hx-quote">{props.request.message}</blockquote></Show>
      <Show when={props.request.decision === "pending"} fallback={<p role="status">{outcome()}</p>}>
        <LifetimeChoice value={props.request.lifetime} onChange={props.onLifetimeChange} />
        <div class="hx-app-knock__actions">
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("denied", props.request.role)}>{t("groups-deny")}</button>
          <ApproveAs roles={group() ? [] : props.request.roles} role={group() ? undefined : props.request.role} name={props.request.person.name}
            onRoleChange={role => props.onRoleChange(role as AccessApprovalView["role"])}
            disabled={!props.request.roles.includes(props.request.role) || !!lifetimeError(props.request.lifetime)}
            onApprove={() => props.onDecision("approved", props.request.role, props.request.lifetime)} />
        </div>
      </Show>
    </article>
  );
}
