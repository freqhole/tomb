import { For } from "solid-js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import type { AccessRole } from "../../../panel/view-models/groups.js";
import { useT } from "../i18n/context.jsx";
import { lifetimeLabel } from "../policy/lifetime-choice.jsx";

export function GrantedAccess(props: {
  grants: readonly { resource: string; role: AccessRole; lifetime: GrantLifetime }[]; // needs: peer.grantLifetime
}) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("access-granted-list")}>
      <h2>{t("access-granted-list")}</h2>
      <ul class="hx-group-panel__list">
        <For each={props.grants}>{grant => (
          <li class="hx-group-panel__row">
            <strong>{grant.resource}</strong>
            <div class="hx-group-panel__status">
              <div>{t(`groups-role-${grant.role}`)}</div>
              <div>{lifetimeLabel(t, grant.lifetime)}</div>
            </div>
          </li>
        )}</For>
      </ul>
    </section>
  );
}
