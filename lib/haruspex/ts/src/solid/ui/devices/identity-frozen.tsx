import { createSignal, createUniqueId, For, Show } from "solid-js";
import type { IdentityFrozenView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";

// needs: peer.devices
export function IdentityFrozen(props: {
  model: IdentityFrozenView;
  onRecover: () => void;
  onDetails: () => void;
}) {
  const t = useT();
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const detailsId = createUniqueId();
  return (
    <section class="hx-flow" aria-label={t("devices-frozen-title")}>
      <h2>{t("devices-frozen-title")}</h2>
      <p class="hx-flow-notice" role="note">{t("devices-frozen-conflict")}</p>
      <p>{t("devices-frozen-detail")}</p>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--primary" onClick={props.onRecover}>{t("devices-frozen-recover")}</button>
        <button type="button" class="hx-button hx-button--secondary" aria-expanded={detailsOpen()} aria-controls={detailsId} onClick={() => {
          setDetailsOpen(open => !open);
          props.onDetails();
        }}>{t("devices-frozen-details")}</button>
      </div>
      <div id={detailsId} hidden={!detailsOpen()}>
        <Show when={detailsOpen()}>
          <ul>
            <For each={props.model.removals}>{removal => <li>{t("devices-frozen-removal", removal)}</li>}</For>
          </ul>
        </Show>
      </div>
    </section>
  );
}
