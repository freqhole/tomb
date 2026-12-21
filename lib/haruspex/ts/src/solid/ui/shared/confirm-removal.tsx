import { Show } from "solid-js";
import { useT } from "../i18n/context.jsx";

export function ConfirmRemoval(props: { name: string; detail?: string; onConfirm: () => void; onCancel: () => void }) {
  const t = useT();
  return (
    <section class="hx-flow-notice" aria-label={t("devices-confirm-removal-of", { name: props.name })}>
      <strong>{t("devices-remove-question", { name: props.name })}</strong>
      <Show when={props.detail}><p>{props.detail}</p></Show>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--danger" onClick={props.onConfirm}>{t("devices-confirm-removal")}</button>
        <button type="button" class="hx-button hx-button--secondary" onClick={props.onCancel}>{t("friends-detail-cancel")}</button>
      </div>
    </section>
  );
}
