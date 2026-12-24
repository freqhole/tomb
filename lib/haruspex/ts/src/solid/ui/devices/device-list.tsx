import { createSignal, For, Show } from "solid-js";
import type { DeviceListView } from "../../../panel/view-models/devices.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { OpenRow } from "../shared/open-row.jsx";

function DeviceInfo(props: { device: DeviceListView["devices"][number]; current?: boolean; removed?: boolean }) {
  const t = useT();
  const date = useDateFormatter();
  const sightings = () => props.device.seenBy ?? [];
  const latest = () => sightings().reduce((best, item) =>
    (Date.parse(item.dateTime) || 0) > (Date.parse(best.dateTime) || 0) ? item : best);
  return (
    <div>
      <strong>{props.device.name}</strong>
      <Show when={props.current}><p class="hx-flow__detail">{t("devices-this-device")}</p></Show>
      <Show when={props.device.lastActive} fallback={
        <Show when={!props.current}>
          <p class="hx-flow__detail">
            <Show when={props.device.lastSeen} fallback={t("devices-not-seen")}>{seen => (
              <time dateTime={seen().dateTime}>{t("devices-last-seen", { when: date(seen().dateTime) || seen().label })}</time>
            )}</Show>
          </p>
        </Show>
      }>{active => (
        <p class="hx-flow__detail"><time dateTime={active().dateTime}>{t("devices-activity-last-active", { when: date(active().dateTime) || active().label })}</time></p>
      )}</Show>
      <Show when={props.device.app}>{app => (
        <p class="hx-flow__detail">{t("devices-activity-app", app())}</p>
      )}</Show>
      <Show when={props.device.conflict}>
        <span class="hx-device-conflict" role="note">{t("devices-conflict-badge")}</span>
        <p class="hx-flow__detail">{t("devices-conflict-detail")}</p>
      </Show>
      <Show when={sightings().length}>
        <details>
          <summary>{t("devices-sightings-summary", {
            n: sightings().length, when: date(latest().dateTime) || latest().dateTime,
          })}</summary>
          <For each={sightings()}>{sighting => (
            <p class="hx-flow__detail">{t("devices-sightings-seen", {
              who: sighting.label, when: date(sighting.dateTime) || sighting.dateTime,
            })}</p>
          )}</For>
        </details>
      </Show>
      <Show when={props.removed && props.device.afterRemoval && sightings()[0]}>{sighting => (
        <p class="hx-flow-notice hx-device-alert" role="alert">{t("devices-sightings-after-removal", {
          who: sighting().label, when: date(sighting().dateTime) || sighting().dateTime,
        })}</p>
      )}</Show>
    </div>
  );
}

type Device = DeviceListView["devices"][number];

/** a device row's one line: this device, else its last activity or last sighting. */
function useDeviceSummary() {
  const t = useT();
  const date = useDateFormatter();
  return (device: Device, current: boolean) => {
    const active = device.lastActive;
    if (active) return t("devices-activity-last-active", { when: date(active.dateTime) || active.label });
    if (current) return t("devices-this-device");
    return device.lastSeen ? t("devices-last-seen", { when: date(device.lastSeen.dateTime) || device.lastSeen.label }) : t("devices-not-seen");
  };
}

/** your devices as rows that open a device screen, where removal and the rest live. */
export function DeviceList(props: {
  model: DeviceListView;
  onLink: () => void;
  onRemove: (action: "ask" | "confirm" | "cancel", id: string) => void;
}) {
  const t = useT();
  const summary = useDeviceSummary();
  const [openId, setOpenId] = createSignal<string>();
  const [lastOpened, setLastOpened] = createSignal<string>();
  let root: HTMLElement | undefined;
  // a removal the host already started opens its device.
  const opened = () => props.model.devices.find(device => device.id === (openId() ?? props.model.removingId));
  const back = (device: Device) => {
    if (props.model.removingId === device.id) props.onRemove("cancel", device.id);
    setOpenId(undefined);
    queueMicrotask(() => root?.querySelector<HTMLElement>('[aria-current="true"]')?.focus());
  };
  return (
    <section ref={el => { root = el; }} class="hx-flow" aria-label={t("devices-my-devices")}>
      <Show when={opened()} fallback={
        <>
          <h2>{t("devices-my-devices")}</h2>
          <ul class="hx-flow__list">
            <For each={props.model.devices}>{device => (
              <li>
                <OpenRow card={{ name: device.name }} label={t("devices-open-device", { name: device.name })}
                  secondary={summary(device, device.id === props.model.currentId)}
                  chips={device.conflict ? [t("devices-conflict-badge")] : []}
                  meta={device.id === props.model.currentId && device.lastActive ? t("devices-this-device") : undefined}
                  selected={lastOpened() === device.id}
                  onSelect={() => { setLastOpened(device.id); setOpenId(device.id); }} />
              </li>
            )}</For>
          </ul>
          <Show when={props.model.removedDevices?.length}>
            <details class="hx-device-removed">
              <summary>{t("devices-activity-removed")}</summary>
              <ul class="hx-flow__list">
                <For each={props.model.removedDevices}>{device => (
                  <li class="hx-flow__row"><DeviceInfo device={device} removed /></li>
                )}</For>
              </ul>
            </details>
          </Show>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={props.onLink}>{t("devices-link-device")}</button>
          </div>
        </>
      }>{device => (
        <>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--secondary" onClick={() => back(device())}>{t("devices-back")}</button>
          </div>
          <h2>{t("devices-detail")}</h2>
          <DeviceInfo device={device()} current={device().id === props.model.currentId} />
          <Show when={device().id !== props.model.currentId}>
            <Show when={props.model.removingId === device().id} fallback={
              <div class="hx-flow__actions">
                <button type="button" class="hx-button hx-button--danger" aria-label={t("devices-remove-device", { name: device().name })}
                  onClick={() => props.onRemove("ask", device().id)}>{t("devices-remove")}</button>
              </div>
            }>
              <div class="hx-flow-notice" aria-label={t("devices-confirm-removal-of", { name: device().name })}>
                <strong>{t("devices-remove-question", { name: device().name })}</strong>
                <p>{t("devices-remove-detail")}</p>
                <div class="hx-flow__actions">
                  <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemove("confirm", device().id)}>{t("devices-confirm-removal")}</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onRemove("cancel", device().id)}>{t("devices-keep")}</button>
                </div>
              </div>
            </Show>
          </Show>
        </>
      )}</Show>
    </section>
  );
}
