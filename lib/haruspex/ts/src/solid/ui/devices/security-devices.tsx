import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { Menu } from "../patterns/menu/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { BackButton, Icon } from "../primitives/index.js";
import { useHostBack } from "../shared/host-back.jsx";

export type SecurityDeviceKind = "this-device" | "laptop" | "phone" | "security-key";
export const SECURITY_DEVICE_ICONS = ["laptop", "desktop", "phone", "tablet", "key"] as const;
export type SecurityDeviceIcon = typeof SECURITY_DEVICE_ICONS[number];

export interface SecurityDeviceItem {
  id: string;
  name: string;
  kind: SecurityDeviceKind;
  icon?: SecurityDeviceIcon;
  active: boolean;
  current?: boolean;
  lastSeen?: string;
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
  protection?: AccountProtectionView;
  onLinkDevice: () => void;
  // a blank name clears the person's label so the default name shows again.
  onEdit: (id: string, change: { name?: string; icon?: SecurityDeviceIcon }) => void; // needs: peer.deviceRename
  onReplaceKey: (id: string) => void; // needs: peer.keyRotation
  onRemove: (id: string) => void; // needs: peer.emergencyRemoval
  onLostOrStolen: (id: string) => void; // needs: peer.emergencyRemoval
  onAddSecurityKey: () => void; // needs: peer.securityKeys
}

const iconOf = (device: SecurityDeviceItem): SecurityDeviceIcon =>
  device.icon ?? (device.kind === "security-key" ? "key" : device.kind === "phone" ? "phone" : "laptop");

/** devices as rows; a row opens the device, where its label, icon, key and removal live. */
export function SecurityDevicesSection(props: SecurityDevicesSectionProps) {
  const t = useT();
  const [openId, setOpenId] = createSignal<string>();
  const [lastOpened, setLastOpened] = createSignal<string>();
  const [nameDraft, setNameDraft] = createSignal("");
  const opened = () => props.devices.find(device => device.id === openId());
  const open = (device: SecurityDeviceItem) => {
    setNameDraft(device.name);
    setLastOpened(device.id);
    setOpenId(device.id);
  };
  // the label saves itself once typing pauses, and right away on blur or back.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const saveName = () => {
    clearTimeout(pending);
    const id = openId();
    if (pending && id) props.onEdit(id, { name: nameDraft().trim().slice(0, 64) });
    pending = undefined;
  };
  onCleanup(saveName);
  const back = () => {
    saveName();
    setOpenId(undefined);
  };
  const hosted = useHostBack(() => !!opened(), () => ({ label: t("devices-back"), run: back }));
  const status = (device: SecurityDeviceItem) => device.current ? t("devices-this-device")
    : device.active ? t("devices-status-active")
      : device.lastSeen ? t("devices-status-last-seen", { when: device.lastSeen }) : t("devices-not-seen");
  const tile = (device: SecurityDeviceItem) => <span class="hx-security-device__icon"><Icon name={iconOf(device)} /></span>;
  return (
    <section class="hx-flow hx-security-devices" data-section="security" data-back-layout aria-label={t("settings-section-security")}>
      <Show when={opened()} fallback={
        <>
          <Show when={props.protection}>{protection => (
            <ProtectAccountChecklist {...protection()} context="settings" onLinkDevice={props.onLinkDevice} onAddSecurityKey={props.onAddSecurityKey} />
          )}</Show>
          <ul class="hx-flow__list">
            <For each={props.devices}>{device => (
              <li>
                <Row title={device.name} label={t("devices-open-device", { name: device.name })} leading={tile(device)}
                  subtitle={status(device)} trailing={<Icon name="chevron-right" />} selected={lastOpened() === device.id}
                  actions={{ primary: () => open(device) }} />
              </li>
            )}</For>
          </ul>
          <div class="hx-actions hx-security-devices__footer">
            <button type="button" class="hx-button hx-button--secondary" onClick={props.onAddSecurityKey}>{t("devices-add-security-key")}</button>
            <button type="button" class="hx-button hx-button--primary" onClick={props.onLinkDevice}>{t("devices-link-device")}</button>
          </div>
        </>
      }>{device => (
        <>
          <Show when={!hosted}><BackButton label={t("devices-back")} onClick={back} /></Show>
          <div class="hx-security-device">
            <Menu icon={iconOf(device())} variant="secondary" label={t("devices-icon-pick", { icon: t(`devices-icon-${iconOf(device())}`) })}
              items={SECURITY_DEVICE_ICONS.map(icon => ({ id: icon, icon, label: t(`devices-icon-${icon}`), onSelect: () => props.onEdit(device().id, { icon }) }))} />
            <div>
              <h3>{device().name}</h3>
              <p class="hx-flow__detail">{status(device())}</p>
              <Show when={device().kind === "security-key"}><p class="hx-flow__detail">{t("devices-security-key-capability")}</p></Show>
            </div>
          </div>
          <label class="hx-security-device__name">
            {t("devices-name-label")}
            <input value={nameDraft()} maxlength="64" placeholder={t("devices-name-placeholder")} onBlur={saveName} onInput={event => {
              setNameDraft(event.currentTarget.value);
              clearTimeout(pending);
              pending = setTimeout(saveName, 400);
            }} />
          </label>
          <div class="hx-actions">
            <Show when={!device().current}>
              <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemove(device().id)}>{t("devices-remove")}</button>
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onLostOrStolen(device().id)}>{t("devices-lost-or-stolen")}</button>
            </Show>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onReplaceKey(device().id)}>{t("devices-replace-key")}</button>
          </div>
        </>
      )}</Show>
    </section>
  );
}
