import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import { DEVICE_ICONS } from "../../../devices/appearance.js";
import type { DeviceListView } from "../../../panel/view-models/devices.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { Menu } from "../patterns/menu/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { BackButton, Badge, Icon, Inline } from "../primitives/index.js";
import { useHostBack } from "../shared/host-back.jsx";
import { DeviceRemovalFlow } from "./security-flows.jsx";

export type SecurityDeviceKind = "this-device" | "laptop" | "phone" | "security-key";
export const SECURITY_DEVICE_ICONS = DEVICE_ICONS;
export type SecurityDeviceIcon = typeof SECURITY_DEVICE_ICONS[number];

type DeviceView = DeviceListView["devices"][number];

/** a device as the peer lists it (activity, sightings, conflict), plus what the person picked for it. */
export interface SecurityDeviceItem extends Omit<DeviceView, "lastSeen"> {
  lastSeen?: DeviceView["lastSeen"];
  kind?: SecurityDeviceKind;
  active?: boolean;
  current?: boolean;
  /** restored from a backup, and no other device or friend has agreed yet. */
  waiting?: boolean;
}

export interface AccountProtectionView {
  hasSecondDevice: boolean;
  hasSecurityKey: boolean;
}

export interface ProtectAccountChecklistProps extends AccountProtectionView {
  context?: "settings" | "first-run";
  onLinkDevice: () => void;
  onAddSecurityKey: () => void; // needs: peer.securityKeys
}

export function ProtectAccountChecklist(props: ProtectAccountChecklistProps) {
  const t = useT();
  const headingId = createUniqueId();
  return (
    <Show when={!props.hasSecondDevice || !props.hasSecurityKey}>
      <section class="hx-protect-account" aria-labelledby={headingId} data-context={props.context}>
        <h4 id={headingId}>{t("devices-protect-title")}</h4>
        <p>{t("devices-protect-detail")}</p>
        <ul>
          <Show when={!props.hasSecondDevice} fallback={<li>{t("devices-protect-device-done")}</li>}>
            <li>
              <span>{t("devices-protect-second-device")}</span>
              <button type="button" class="hx-button hx-button--secondary" onClick={props.onLinkDevice}>{t("devices-link-device")}</button>
            </li>
          </Show>
          <Show when={!props.hasSecurityKey} fallback={<li>{t("devices-protect-key-done")}</li>}>
            <li>
              <span>{t("devices-protect-security-key")}</span>
              <button type="button" class="hx-button hx-button--secondary" onClick={props.onAddSecurityKey}>{t("devices-add-security-key")}</button>
            </li>
          </Show>
        </ul>
        <p class="hx-flow__detail">{t("devices-protect-recovery-note")}</p>
      </section>
    </Show>
  );
}

export interface SecurityDevicesSectionProps {
  devices: readonly SecurityDeviceItem[];
  /** removed keys, collapsed under the list; one seen again raises an alert. */
  removed?: readonly SecurityDeviceItem[];
  protection?: AccountProtectionView;
  onLinkDevice: () => void;
  /** asked only after the person confirms in the removal steps. */
  onRemove: (id: string) => void;
  // the actions below are hidden until a host wires them.
  onEdit?: (id: string, change: { name?: string; icon?: SecurityDeviceIcon }) => void;
  onReplaceKey?: (id: string) => void; // needs: peer.keyRotation
  onLostOrStolen?: (id: string) => void; // needs: peer.emergencyRemoval
  onAddSecurityKey?: () => void; // needs: peer.securityKeys
  /** the armed recovery code, listed with the devices; it can be removed here or in backup settings. */
  recovery?: { addedAt: number | null; onRemove: () => void };
  /** a refusal after a restore barred this device; erase lives in the danger zone. */
  refused?: "already_used" | "no_longer_works";
}

const iconOf = (device: SecurityDeviceItem): SecurityDeviceIcon =>
  device.icon ?? (device.kind === "security-key" ? "key" : device.kind === "phone" ? "phone" : "laptop");

/** devices as rows; a row opens the device, where its activity, label, icon, key and removal live. */
export function SecurityDevicesSection(props: SecurityDevicesSectionProps) {
  const t = useT();
  const date = useDateFormatter();
  const [openId, setOpenId] = createSignal<string>();
  const [lastOpened, setLastOpened] = createSignal<string>();
  let root: HTMLElement | undefined;
  const [nameDraft, setNameDraft] = createSignal("");
  const [removing, setRemoving] = createSignal<"explain" | "confirm">();
  const opened = () => props.devices.find(device => device.id === openId());
  const open = (device: SecurityDeviceItem) => {
    setNameDraft(device.name);
    setRemoving(undefined);
    setLastOpened(device.id);
    setOpenId(device.id);
  };
  // the label saves itself once typing pauses, and right away on blur or back.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const saveName = () => {
    clearTimeout(pending);
    const id = openId();
    if (pending && id) {
      const name = nameDraft().trim().slice(0, 64);
      if (name) props.onEdit?.(id, { name });
      else setNameDraft(opened()?.name ?? "");
    }
    pending = undefined;
  };
  onCleanup(saveName);
  const back = () => {
    saveName();
    setRemoving(undefined);
    setOpenId(undefined);
    queueMicrotask(() => root?.querySelector<HTMLElement>('[aria-current="true"]')?.focus());
  };
  const hosted = useHostBack(() => !!opened(), () => ({ label: t("devices-back"), run: back }));
  const when = (at: { label: string; dateTime: string }) => date(at.dateTime) || at.label;
  const status = (device: SecurityDeviceItem) => device.waiting ? t("devices-recovery-waiting")
    : device.lastActive ? t("devices-activity-last-active", { when: when(device.lastActive) })
    : device.current ? t("devices-this-device")
      : device.active ? t("devices-status-active")
        : device.lastSeen ? t("devices-last-seen", { when: when(device.lastSeen) }) : t("devices-not-seen");
  const tile = (device: SecurityDeviceItem) => <span class="hx-security-device__icon"><Icon name={iconOf(device)} /></span>;
  const sightings = (device: SecurityDeviceItem) => device.seenBy ?? [];
  const appText = ({ appLabel }: SecurityDeviceItem) => appLabel && (appLabel.host ? t("devices-app-on-host", { name: appLabel.name, host: appLabel.host }) : appLabel.name);
  return (
    <section ref={el => { root = el; }} class="hx-flow hx-security-devices" data-section="security" data-back-layout aria-label={t("settings-section-security")}>
      <Show when={opened()} fallback={
        <>
          <Show when={props.protection}>{protection => (
            <ProtectAccountChecklist {...protection()} context="settings" onLinkDevice={props.onLinkDevice} onAddSecurityKey={() => props.onAddSecurityKey?.()} />
          )}</Show>
          <Show when={props.refused}>{reason => (
            <p class="hx-flow__detail" role="alert">{t(reason() === "already_used" ? "first-run-refused-already-used" : "first-run-refused-no-longer-works")}</p>
          )}</Show>
          <ul class="hx-flow__list">
            <For each={props.devices}>{device => (
              <li>
                <Row title={device.name} label={t("devices-open-device", { name: device.name })} leading={tile(device)}
                  subtitle={status(device)} detail={appText(device)} meta={device.current && (device.lastActive || device.waiting) ? t("devices-this-device") : undefined}
                  trailing={<Inline><Show when={device.conflict}><Badge tone="warning">{t("devices-conflict-badge")}</Badge></Show><Icon name="chevron-right" /></Inline>}
                  selected={lastOpened() === device.id} actions={{ primary: () => open(device) }} />
              </li>
            )}</For>
            <Show when={props.recovery}>{recovery => (
              <li class="hx-flow__row hx-security-device__recovery">
                <span class="hx-security-device__icon"><Icon name="key" /></span>
                <div>
                  <strong>{t("devices-recovery-code")}</strong>
                  <Show when={recovery().addedAt}>{at => <p class="hx-flow__detail">{t("devices-recovery-code-added", { when: date(at()) })}</p>}</Show>
                </div>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => recovery().onRemove()}>{t("devices-recovery-code-remove")}</button>
              </li>
            )}</Show>
          </ul>
          <Show when={props.removed?.length}>
            <details class="hx-device-removed">
              <summary>{t("devices-activity-removed")}</summary>
              <ul class="hx-flow__list">
                <For each={props.removed}>{device => (
                  <li class="hx-flow__row">
                    <strong>{device.name}</strong>
                    <p class="hx-flow__detail">{status(device)}</p>
                    <Show when={appText(device)}>{text => <p class="hx-flow__detail">{text()}</p>}</Show>
                    <Show when={device.afterRemoval && sightings(device)[0]}>{sighting => (
                      <p class="hx-flow-notice hx-device-alert" role="alert">{t("devices-sightings-after-removal", { who: sighting().label, when: when(sighting()) })}</p>
                    )}</Show>
                  </li>
                )}</For>
              </ul>
            </details>
          </Show>
          <div class="hx-actions hx-security-devices__footer">
            <Show when={props.onAddSecurityKey}>
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAddSecurityKey?.()}>{t("devices-add-security-key")}</button>
            </Show>
            <button type="button" class="hx-button hx-button--primary" onClick={props.onLinkDevice}>{t("devices-link-device")}</button>
          </div>
        </>
      }>{device => (
        <>
          <Show when={!hosted}><BackButton label={t("devices-back")} onClick={back} /></Show>
          <div class="hx-security-device">
            <Show when={props.onEdit} fallback={tile(device())}>
              <Menu icon={iconOf(device())} variant="secondary" label={t("devices-icon-pick", { icon: t(`devices-icon-${iconOf(device())}`) })}
                items={SECURITY_DEVICE_ICONS.map(icon => ({ id: icon, icon, label: t(`devices-icon-${icon}`), onSelect: () => props.onEdit?.(device().id, { icon }) }))} />
            </Show>
            <div>
              <h3>{device().name}</h3>
              <p class="hx-flow__detail"><time dateTime={(device().lastActive ?? device().lastSeen)?.dateTime}>{status(device())}</time></p>
              <Show when={device().current && device().lastActive}><p class="hx-flow__detail">{t("devices-this-device")}</p></Show>
              <Show when={appText(device())}>{text => <p class="hx-flow__detail">{text()}</p>}</Show>
              <Show when={device().app}>{app => <p class="hx-flow__detail">{t("devices-activity-app", app())}</p>}</Show>
              <Show when={device().kind === "security-key"}><p class="hx-flow__detail">{t("devices-security-key-capability")}</p></Show>
            </div>
          </div>
          <Show when={device().conflict}>
            <p class="hx-flow-notice" role="note"><strong>{t("devices-conflict-badge")}</strong> {t("devices-conflict-detail")}</p>
          </Show>
          <Show when={sightings(device()).length}>
            <details>
              <summary>{t("devices-sightings-summary", {
                n: sightings(device()).length,
                when: when(sightings(device()).reduce((best, item) => (Date.parse(item.dateTime) || 0) > (Date.parse(best.dateTime) || 0) ? item : best)),
              })}</summary>
              <For each={sightings(device())}>{sighting => (
                <p class="hx-flow__detail">{t("devices-sightings-seen", { who: sighting.label, when: when(sighting) })}</p>
              )}</For>
            </details>
          </Show>
          <Show when={props.onEdit}>
            <label class="hx-security-device__name">
              {t("devices-name-label")}
              <input value={nameDraft()} maxlength="64" placeholder={t("devices-name-placeholder")} onBlur={saveName} onInput={event => {
                setNameDraft(event.currentTarget.value);
                clearTimeout(pending);
                pending = setTimeout(saveName, 400);
              }} />
            </label>
          </Show>
          <Show when={removing()} fallback={
            <div class="hx-actions">
              <Show when={!device().current}>
                <button type="button" class="hx-button hx-button--danger" onClick={() => setRemoving("explain")}>{t("devices-remove")}</button>
                <Show when={props.onLostOrStolen}>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onLostOrStolen?.(device().id)}>{t("devices-lost-or-stolen")}</button>
                </Show>
              </Show>
              <Show when={props.onReplaceKey}>
                <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onReplaceKey?.(device().id)}>{t("devices-replace-key")}</button>
              </Show>
            </div>
          }>{step => (
            <DeviceRemovalFlow deviceName={device().name} step={step()} hasSecurityKey={false}
              onContinue={() => setRemoving("confirm")} onCancel={() => setRemoving(undefined)} onRequestSecurityKey={() => undefined}
              onConfirm={() => { setRemoving(undefined); props.onRemove(device().id); }} />
          )}</Show>
        </>
      )}</Show>
    </section>
  );
}
