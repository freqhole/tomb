import { Show } from "solid-js";
import type { DeviceSyncView, SyncNoticeView } from "../../../panel/view-models/devices.js";

export function DeviceSyncStatus(props: { model: DeviceSyncView }) {
  const detail = () => {
    const model = props.model;
    switch (model.status) {
      case "syncing": return "syncing with your devices";
      case "offline": return "offline; changes will sync when a linked device can be reached";
      case "up-to-date": return `up to date · last synced ${model.lastSync}`;
      case "failed": return `could not sync: ${model.detail}`;
    }
  };
  return <p class="hx-device-sync" role="status">{detail()}</p>;
}

export function DeviceSyncNotice(props: { notice: SyncNoticeView; onUndo: () => void }) {
  return (
    <aside class="hx-flow-notice" aria-label="updated on another device">
      <strong role="status">updated on another device</strong>
      <p>{props.notice.field} was updated on {props.notice.device}.</p>
      <Show when={props.notice.canUndo}>
        <button type="button" class="hx-button hx-button--secondary" onClick={props.onUndo}>undo</button>
      </Show>
    </aside>
  );
}
