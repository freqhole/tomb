import { For, Show } from "solid-js";
import type { DeviceListView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";

export function DeviceList(props: {
  model: DeviceListView;
  onLink: () => void;
  onRemove: (action: "ask" | "confirm" | "cancel", id: string) => void;
}) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("devices-my-devices")}>
      <h2>{t("devices-my-devices")}</h2>
      <ul class="hx-flow__list">
        <For each={props.model.devices}>{device => (
          <li class="hx-flow__row">
            <div>
              <strong>{device.name}</strong>
              <Show when={device.id === props.model.currentId} fallback={
                <p class="hx-flow__detail">
                  <Show when={device.lastSeen} fallback={t("devices-not-seen")}>{seen => (
                    <time dateTime={seen().dateTime}>{t("devices-last-seen", { when: seen().label })}</time>
                  )}</Show>
                </p>
              }>
                <p class="hx-flow__detail">{t("devices-this-device")}</p>
              </Show>
            </div>
            <Show when={device.id !== props.model.currentId && props.model.removingId !== device.id}>
              <button type="button" class="hx-button hx-button--danger" aria-label={t("devices-remove-device", { name: device.name })} onClick={() => props.onRemove("ask", device.id)}>{t("devices-remove")}</button>
            </Show>
            <Show when={props.model.removingId === device.id && device.id !== props.model.currentId}>
              <div class="hx-flow-notice" aria-label={t("devices-confirm-removal-of", { name: device.name })}>
                <strong>{t("devices-remove-question", { name: device.name })}</strong>
                <p>{t("devices-remove-detail")}</p>
                <div class="hx-flow__actions">
                  <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemove("confirm", device.id)}>{t("devices-confirm-removal")}</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onRemove("cancel", device.id)}>{t("devices-keep")}</button>
                </div>
              </div>
            </Show>
          </li>
        )}</For>
      </ul>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--primary" onClick={props.onLink}>{t("devices-link-device")}</button>
      </div>
    </section>
  );
}
