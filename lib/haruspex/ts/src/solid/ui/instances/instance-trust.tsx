import { createSignal, For, Show } from "solid-js";
import type { InstanceTrustReference, InstanceTrustView, TrustedGroupGrant } from "../../../panel/view-models/instances.js";
import { useT } from "../i18n/context.jsx";
import { ConfirmRemoval } from "../shared/confirm-removal.jsx";

const roles = ["viewer", "member", "admin"] as const;

export function InstanceTrust(props: {
  model: InstanceTrustView;
  groups: readonly InstanceTrustReference[];
  issuers: readonly InstanceTrustReference[];
  onSave: (rule: TrustedGroupGrant, id?: string) => void;
  onRemove: (id: string) => void;
}) {
  const t = useT();
  const [editing, setEditing] = createSignal<"new" | InstanceTrustView["rules"][number]>();
  const [removing, setRemoving] = createSignal<string>();
  return (
    <section class="hx-flow" aria-label={t("instances-trust-title")}>
      <h2>{t("instances-trust-title")}</h2>
      <p>{t("instances-trust-detail")}</p>
      <Show when={props.model.rules.length} fallback={<p>{t("instances-trust-empty")}</p>}>
        <ul class="hx-flow__list"><For each={props.model.rules}>{rule => (
          <li class="hx-flow__stack">
            <dl class="hx-flow__facts">
              <dt>{t("groups-name")}</dt><dd>{t("instances-trust-reference", rule.group)}</dd>
              <dt>{t("groups-issued-by")}</dt><dd>{t("instances-trust-reference", rule.issuer)}</dd>
              <dt>{t("groups-grant-role")}</dt><dd>{t(`groups-role-${rule.role}`)}</dd>
              <dt>{t("instances-resource")}</dt><dd>{rule.resource}</dd>
            </dl>
            <Show when={removing() === rule.id} fallback={
              <div class="hx-flow__actions">
                <button type="button" class="hx-button hx-button--secondary" aria-label={t("instances-edit-rule", { group: rule.group.name, issuer: rule.issuer.name, resource: rule.resource })}
                  onClick={() => { setRemoving(undefined); setEditing(rule); }}>{t("instances-edit")}</button>
                <button type="button" class="hx-button hx-button--danger" aria-label={t("instances-remove-rule", { group: rule.group.name, issuer: rule.issuer.name, resource: rule.resource })}
                  onClick={() => { setEditing(undefined); setRemoving(rule.id); }}>{t("devices-remove")}</button>
              </div>
            }>
              <ConfirmRemoval name={t("instances-rule-name", { group: rule.group.name, issuer: rule.issuer.name, resource: rule.resource })} detail={t("instances-remove-rule-detail")}
                onCancel={() => setRemoving(undefined)} onConfirm={() => { setRemoving(undefined); props.onRemove(rule.id); }} />
            </Show>
          </li>
        )}</For></ul>
      </Show>
      <Show keyed when={editing()} fallback={
        <div class="hx-flow__actions"><button type="button" class="hx-button hx-button--primary" onClick={() => { setRemoving(undefined); setEditing("new"); }}>{t("instances-add")}</button></div>
      }>{selection => {
        const rule = selection === "new" ? undefined : selection;
        const [invalid, setInvalid] = createSignal(false);
        return <form aria-label={t(rule ? "instances-edit" : "instances-add")} onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const group = props.groups.find(option => option.id === data.get("group"));
          const issuer = props.issuers.find(option => option.id === data.get("issuer"));
          const role = roles.find(option => option === data.get("role"));
          const resource = String(data.get("resource") ?? "").trim();
          if (!group || !issuer || !role || !resource) { setInvalid(true); return; }
          props.onSave({ group, issuer, role, resource }, rule?.id);
          setEditing(undefined);
        }}>
          <label>{t("groups-name")}<select name="group" required>
            <option value="" selected={!rule}>{t("instances-select-group")}</option>
            <For each={props.groups}>{group => <option value={group.id} selected={group.id === rule?.group.id}>{t("instances-trust-reference", group)}</option>}</For>
          </select></label>
          <label>{t("groups-issued-by")}<select name="issuer" required>
            <option value="" selected={!rule}>{t("instances-select-issuer")}</option>
            <For each={props.issuers}>{issuer => <option value={issuer.id} selected={issuer.id === rule?.issuer.id}>{t("instances-trust-reference", issuer)}</option>}</For>
          </select></label>
          <label>{t("groups-grant-role")}<select name="role">
            <For each={roles}>{role => <option value={role} selected={role === (rule?.role ?? "viewer")}>{t(`groups-role-${role}`)}</option>}</For>
          </select></label>
          <label>{t("instances-resource")}<input name="resource" required value={rule?.resource ?? ""} /></label>
          <Show when={invalid()}><p role="alert">{t("instances-rule-invalid")}</p></Show>
          <div class="hx-flow__actions">
            <button type="submit" class="hx-button hx-button--primary">{t("instances-save")}</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => setEditing(undefined)}>{t("friends-detail-cancel")}</button>
          </div>
        </form>;
      }}</Show>
    </section>
  );
}
