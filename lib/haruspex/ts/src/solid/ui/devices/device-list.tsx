import { For, Show } from "solid-js";
import type { DeviceListView } from "../../../panel/view-models/devices.js";

export function DeviceList(props: {
  model: DeviceListView;
  onLink: () => void;
  onRemove: (action: "ask" | "confirm" | "cancel", id: string) => void;
}) {
  return (
    <section class="hx-flow" aria-label="my devices">
      <h2>my devices</h2>
      <ul class="hx-flow__list">
        <For each={props.model.devices}>{device => (
          <li class="hx-flow__row">
            <div>
              <strong>{device.name}</strong>
              <Show when={device.id === props.model.currentId} fallback={
                <p class="hx-flow__detail">
                  <Show when={device.lastSeen} fallback="not seen yet">{seen => (
                    <>last seen <time dateTime={seen().dateTime}>{seen().label}</time></>
                  )}</Show>
                </p>
              }>
                <p class="hx-flow__detail">this device</p>
              </Show>
            </div>
            <Show when={device.id !== props.model.currentId && props.model.removingId !== device.id}>
              <button type="button" class="hx-button hx-button--danger" aria-label={`remove ${device.name}`} onClick={() => props.onRemove("ask", device.id)}>remove</button>
            </Show>
            <Show when={props.model.removingId === device.id && device.id !== props.model.currentId}>
              <div class="hx-flow-notice" aria-label={`confirm removal of ${device.name}`}>
                <strong>remove {device.name}?</strong>
                <p>this device will no longer be able to use this identity.</p>
                <div class="hx-flow__actions">
                  <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemove("confirm", device.id)}>confirm removal</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onRemove("cancel", device.id)}>keep device</button>
                </div>
              </div>
            </Show>
          </li>
        )}</For>
      </ul>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--primary" onClick={props.onLink}>link a device</button>
      </div>
    </section>
  );
}
