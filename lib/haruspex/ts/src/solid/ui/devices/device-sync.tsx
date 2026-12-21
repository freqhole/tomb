import { Show } from "solid-js";
import type { DeviceSyncView, SyncNoticeView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";

export function DeviceSyncStatus(props: { model: DeviceSyncView }) {
  const t = useT();
  const detail = () => {
    const model = props.model;
    switch (model.status) {
      case "syncing": return t("devices-sync-syncing");
      case "offline": return t("devices-sync-offline");
      case "up-to-date": return t("devices-sync-up-to-date", { when: model.lastSync });
      case "failed": return t("devices-sync-failed", { detail: model.detail });
    }
  };
  return <p class="hx-device-sync" role="status">{detail()}</p>;
}

export function DeviceSyncNotice(props: { notice: SyncNoticeView; onUndo: () => void }) {
  const t = useT();
  return (
    <aside class="hx-flow-notice" aria-label={t("devices-updated-elsewhere")}>
      <strong role="status">{t("devices-updated-elsewhere")}</strong>
      <p>{t("devices-updated-field", { field: props.notice.field, device: props.notice.device })}</p>
      <Show when={props.notice.canUndo}>
        <button type="button" class="hx-button hx-button--secondary" onClick={props.onUndo}>{t("devices-undo")}</button>
      </Show>
    </aside>
  );
}
