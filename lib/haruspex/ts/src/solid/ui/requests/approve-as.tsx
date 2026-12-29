import { Show } from "solid-js";
import { roleLabel } from "../apps/app-invite-sheet.jsx";
import { useT } from "../i18n/context.jsx";
import { Menu } from "../patterns/menu/index.jsx";
import { Button } from "../primitives/index.js";

/**
 * approve a request to get in: the button names the role it grants, and the chevron picks another.
 * one control for app knocks and access requests in the inbox, for apps and groups alike.
 */
export function ApproveAs(props: {
  /** the roles an approval can grant, least privileged first. */
  roles: readonly string[];
  role?: string;
  onRoleChange: (role: string) => void;
  onApprove: () => void;
  /** who is being let in, for the chevron's name. */
  name: string;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <div class="hx-approve-as">
      <Button variant="primary" disabled={props.disabled} onClick={() => props.onApprove()}>
        {props.role ? t("apps-knock-approve-as", { role: roleLabel(t, props.role) }) : t("apps-knock-approve")}
      </Button>
      <Show when={props.roles.length > 1}>
        <Menu variant="primary" icon="chevron-down" label={t("apps-knock-approve-role", { name: props.name })}
          items={props.roles.map(value => ({ id: value, label: roleLabel(t, value), onSelect: () => props.onRoleChange(value) }))} />
      </Show>
    </div>
  );
}
