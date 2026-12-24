import { createSignal, createUniqueId, For, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";

export type SecurityDeviceKind = "this-device" | "laptop" | "phone" | "security-key";

export interface SecurityDeviceItem {
  id: string;
  name: string;
  kind: SecurityDeviceKind;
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
  onLinkDevice: () => void; // needs: peer.deviceLink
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
  onLinkDevice: () => void; // needs: peer.deviceLink
  onRename: (id: string, name: string) => void; // needs: peer.deviceRename
  onReplaceKey: (id: string) => void; // needs: peer.keyRotation
  onRemove: (id: string) => void; // needs: peer.emergencyRemoval
  onLostOrStolen: (id: string) => void; // needs: peer.emergencyRemoval
  onAddSecurityKey: () => void; // needs: peer.securityKeys
}

export function SecurityDevicesSection(props: SecurityDevicesSectionProps) {
  const t = useT();
  const headingId = createUniqueId();
  const [editingId, setEditingId] = createSignal<string>();
  const [nameDraft, setNameDraft] = createSignal("");
  const beginRename = (device: SecurityDeviceItem) => {
    setNameDraft(device.name);
    setEditingId(device.id);
  };
  const saveRename = (event: SubmitEvent, device: SecurityDeviceItem) => {
    event.preventDefault();
    const name = nameDraft().trim().slice(0, 64);
    if (!name) return;
    props.onRename(device.id, name);
    setEditingId(undefined);
  };
  return (
    <section class="hx-settings__section hx-flow hx-security-devices" data-section="security" aria-labelledby={headingId}>
      <h3 id={headingId} class="hx-settings__section-heading">{t("settings-section-security")}</h3>
      <Show when={props.protection}>{protection => (
        <ProtectAccountChecklist
          {...protection()}
          context="settings"
          onLinkDevice={props.onLinkDevice}
          onAddSecurityKey={props.onAddSecurityKey}
        />
      )}</Show>
      <ul class="hx-flow__list hx-security-devices__list">
        <For each={props.devices}>{device => (
          <li class="hx-flow__row hx-security-device" data-kind={device.kind}>
            <span class="hx-security-device__icon" aria-hidden="true" />
            <div class="hx-security-device__info">
              <strong>{device.name}</strong>
              <span>{t(`devices-kind-${device.kind}`)}</span>
              <Show when={device.current}>{t("devices-this-device")}</Show>
              <Show when={device.active} fallback={device.lastSeen ? t("devices-status-last-seen", { when: device.lastSeen }) : t("devices-not-seen")}>
                {t("devices-status-active")}
              </Show>
              <Show when={device.kind === "security-key"}>
                <span>{t("devices-security-key-capability")}</span>
              </Show>
            </div>
            <Show when={editingId() === device.id} fallback={
              <details class="hx-security-device__menu">
                <summary aria-label={t("devices-row-actions", { name: device.name })}>{t("devices-actions")}</summary>
                <div class="hx-security-device__actions">
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => beginRename(device)}>{t("devices-rename")}</button>
                  <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onReplaceKey(device.id)}>{t("devices-replace-key")}</button>
                  <Show when={!device.current}>
                    <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemove(device.id)}>{t("devices-remove")}</button>
                    <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onLostOrStolen(device.id)}>{t("devices-lost-or-stolen")}</button>
                  </Show>
                </div>
              </details>
            }>
              <form class="hx-security-device__rename" onSubmit={event => saveRename(event, device)}>
                <label>
                  {t("devices-name-label")}
                  <input value={nameDraft()} maxlength="64" required onInput={event => setNameDraft(event.currentTarget.value)} />
                </label>
                <button type="submit" class="hx-button hx-button--primary">{t("devices-save-name")}</button>
              </form>
            </Show>
          </li>
        )}</For>
      </ul>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--primary" onClick={props.onLinkDevice}>{t("devices-link-device")}</button>
        <button type="button" class="hx-button hx-button--secondary" onClick={props.onAddSecurityKey}>{t("devices-add-security-key")}</button>
      </div>
    </section>
  );
}
