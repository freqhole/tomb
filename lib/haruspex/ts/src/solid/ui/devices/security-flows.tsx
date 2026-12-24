import { createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import { useT } from "../i18n/context.jsx";
import type { SecurityDeviceItem } from "./security-devices.js";

export interface DeviceNameStepProps {
  value: string;
  defaultName: string;
  onChange: (value: string) => void;
  onSave: (name: string | undefined) => void; // needs: peer.deviceRename
}

export function DeviceNameStep(props: DeviceNameStepProps) {
  const t = useT();
  return (
    <form class="hx-flow hx-security-flow" onSubmit={event => {
      event.preventDefault();
      props.onSave(props.value.trim() || undefined);
    }}>
      <h2>{t("devices-name-step-heading")}</h2>
      <p>{t("devices-name-default", { name: props.defaultName })}</p>
      <label>
        {t("devices-name-label")}
        <input value={props.value} maxlength="64" placeholder={t("devices-name-placeholder")} onInput={event => props.onChange(event.currentTarget.value)} />
      </label>
      <div class="hx-flow__actions">
        <button type="submit" class="hx-button hx-button--primary">{t("devices-name-continue")}</button>
      </div>
    </form>
  );
}

export interface AddSecurityKeyProps {
  label: string;
  step: "label" | "prompt" | "done";
  onLabelChange: (value: string) => void;
  onStart: () => void; // needs: peer.securityKeys
  onFinish: (label: string) => void; // needs: peer.securityKeys
}

export function AddSecurityKeyFlow(props: AddSecurityKeyProps) {
  const t = useT();
  return (
    <section class="hx-flow hx-security-flow" aria-label={t("devices-security-key-heading")}>
      <h2>{t("devices-security-key-heading")}</h2>
      <p>{t("devices-security-key-detail")}</p>
      <Switch>
        <Match when={props.step === "label"}>
          <label>
            {t("devices-security-key-label")}
            <input value={props.label} maxlength="64" required onInput={event => props.onLabelChange(event.currentTarget.value)} />
          </label>
          <button type="button" class="hx-button hx-button--primary" disabled={!props.label.trim()} onClick={props.onStart}>{t("devices-security-key-start")}</button>
        </Match>
        <Match when={props.step === "prompt"}>
          <p role="status">{t("devices-security-key-prompt")}</p>
          <button type="button" class="hx-button hx-button--primary" onClick={() => props.onFinish(props.label.trim())}>{t("devices-security-key-finish")}</button>
        </Match>
        <Match when={props.step === "done"}>
          <p role="status">{t("devices-security-key-done")}</p>
        </Match>
      </Switch>
    </section>
  );
}

export interface DeviceRemovalFlowProps {
  deviceName: string;
  step: "explain" | "confirm" | "security-key" | "done";
  hasSecurityKey: boolean;
  onContinue: () => void;
  onRequestSecurityKey: () => void; // needs: peer.securityKeys
  onConfirm: () => void; // needs: peer.emergencyRemoval
  onCancel: () => void;
}

export function DeviceRemovalFlow(props: DeviceRemovalFlowProps) {
  const t = useT();
  const headingId = createUniqueId();
  const [understood, setUnderstood] = createSignal(false);
  return (
    <section class="hx-flow hx-security-flow" aria-labelledby={headingId}>
      <h2 id={headingId}>{t("devices-remove-explanation-heading")}</h2>
      <p>{t("devices-remove-question", { name: props.deviceName })}</p>
      <Switch>
        <Match when={props.step === "explain"}>
          <ul>
            <li>{t("devices-remove-explanation-stop")}</li>
            <li>{t("devices-remove-explanation-friends")}</li>
            <li>{t("devices-remove-explanation-undo")}</li>
            <li>{t("devices-remove-explanation-copies")}</li>
          </ul>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={props.onContinue}>{t("devices-remove-continue")}</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={props.onCancel}>{t("devices-keep")}</button>
          </div>
        </Match>
        <Match when={props.step === "confirm"}>
          <label class="hx-security-flow__confirm">
            <input type="checkbox" checked={understood()} onChange={event => setUnderstood(event.currentTarget.checked)} />
            {t("devices-remove-strong-confirm")}
          </label>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--danger" disabled={!understood()} onClick={() => props.hasSecurityKey ? props.onRequestSecurityKey() : props.onConfirm()}>
              {t(props.hasSecurityKey ? "devices-remove-security-key" : "devices-confirm-removal")}
            </button>
            <button type="button" class="hx-button hx-button--secondary" onClick={props.onCancel}>{t("devices-keep")}</button>
          </div>
        </Match>
        <Match when={props.step === "security-key"}>
          <p role="status">{t("devices-security-key-prompt")}</p>
          <button type="button" class="hx-button hx-button--primary" onClick={props.onConfirm}>{t("devices-remove-security-key")}</button>
        </Match>
        <Match when={props.step === "done"}>
          <p role="status">{t("devices-remove-done")}</p>
        </Match>
      </Switch>
    </section>
  );
}

export interface LostDeviceFlowProps {
  devices: readonly Pick<SecurityDeviceItem, "id" | "name">[];
  selectedId?: string;
  step: "select" | "summary" | "confirm" | "done";
  hasOtherDevice: boolean;
  hasSecurityKey: boolean;
  onSelect: (id: string) => void;
  onContinue: () => void;
  onConfirm: () => void; // needs: peer.emergencyRemoval
  onReplaceKeys: () => void; // needs: peer.keyRotation
  onAddDevice: () => void; // needs: peer.deviceLink
  onAddSecurityKey: () => void; // needs: peer.securityKeys
}

export function LostDeviceFlow(props: LostDeviceFlowProps) {
  const t = useT();
  const [understood, setUnderstood] = createSignal(false);
  const selected = () => props.devices.find(device => device.id === props.selectedId);
  const cannotRecover = () => !props.hasOtherDevice && !props.hasSecurityKey;
  return (
    <section class="hx-flow hx-security-flow" aria-label={t("devices-lost-heading")}>
      <h2>{t("devices-lost-heading")}</h2>
      <Show when={cannotRecover()} fallback={
        <Switch>
          <Match when={props.step === "select"}>
            <p>{t("devices-lost-select")}</p>
            <fieldset class="hx-security-flow__choices">
              <For each={props.devices}>{device => (
                <label>
                  <input type="radio" name="lost-device" value={device.id} checked={props.selectedId === device.id} onChange={() => props.onSelect(device.id)} />
                  {device.name}
                </label>
              )}</For>
            </fieldset>
            <button type="button" class="hx-button hx-button--primary" disabled={!props.selectedId} onClick={props.onContinue}>{t("devices-remove-continue")}</button>
          </Match>
          <Match when={props.step === "summary"}>
            <Show when={selected()}>{device => <p>{t("devices-lost-summary")} {device().name}</p>}</Show>
            <button type="button" class="hx-button hx-button--primary" onClick={props.onContinue}>{t("devices-remove-continue")}</button>
          </Match>
          <Match when={props.step === "confirm"}>
            <p>{t("devices-lost-summary")}</p>
            <label class="hx-security-flow__confirm">
              <input type="checkbox" checked={understood()} onChange={event => setUnderstood(event.currentTarget.checked)} />
              {t("devices-lost-confirm-label")}
            </label>
            <button type="button" class="hx-button hx-button--primary" disabled={!understood()} onClick={props.onConfirm}>{t("devices-lost-confirm")}</button>
          </Match>
          <Match when={props.step === "done"}>
            <p role="status">{t("devices-lost-done")}</p>
            <button type="button" class="hx-button hx-button--secondary" onClick={props.onReplaceKeys}>{t("devices-lost-replace-keys")}</button>
          </Match>
        </Switch>
      }>
        <p role="note">{t("devices-lost-unrecoverable")}</p>
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--primary" onClick={props.onAddDevice}>{t("devices-link-device")}</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={props.onAddSecurityKey}>{t("devices-add-security-key")}</button>
        </div>
      </Show>
    </section>
  );
}

export type RotationInterval = "one-day" | "one-week" | "one-month" | "until-finished";

export interface KeyRotationPickerProps {
  value: RotationInterval;
  maxOverlap?: RotationInterval;
  urgent?: boolean;
  onChange: (value: RotationInterval) => void;
  onStart: () => void; // needs: peer.keyRotation
}

const rotationOptions: readonly RotationInterval[] = ["one-day", "one-week", "one-month", "until-finished"];

function rotationLabel(t: ReturnType<typeof useT>, interval: RotationInterval) {
  switch (interval) {
    case "one-day": return t("devices-rotation-one-day");
    case "one-week": return t("devices-rotation-one-week");
    case "one-month": return t("devices-rotation-one-month");
    case "until-finished": return t("devices-rotation-until-finished");
  }
}

export function KeyRotationPicker(props: KeyRotationPickerProps) {
  const t = useT();
  const maxIndex = () => props.maxOverlap ? rotationOptions.indexOf(props.maxOverlap) : rotationOptions.length - 1;
  return (
    <section class="hx-flow hx-security-flow" aria-label={t("devices-rotation-heading")}>
      <h2>{t("devices-rotation-heading")}</h2>
      <p>{t("devices-rotation-detail")}</p>
      <Show when={props.urgent} fallback={
        <>
          <Show when={props.maxOverlap}>
            {maximum => <p class="hx-flow__detail">{t("devices-rotation-cap", { duration: rotationLabel(t, maximum()) })}</p>}
          </Show>
          <fieldset class="hx-security-flow__choices">
            <For each={rotationOptions}>{(interval, index) => (
              <label>
                <input
                  type="radio"
                  name="rotation-overlap"
                  value={interval}
                  checked={props.value === interval}
                  disabled={index() > maxIndex()}
                  onChange={() => props.onChange(interval)}
                />
                {rotationLabel(t, interval)}
              </label>
            )}</For>
          </fieldset>
          <button type="button" class="hx-button hx-button--primary" onClick={props.onStart}>{t("devices-rotation-start")}</button>
        </>
      }>
        <p role="note">{t("devices-rotation-urgent-detail")}</p>
        <button type="button" class="hx-button hx-button--primary" onClick={props.onStart}>{t("devices-rotation-start-urgent")}</button>
      </Show>
    </section>
  );
}

export function RotationStatusCard(props: { until: string; updated: number; total: number; onFinish: () => void }) {
  const t = useT();
  return (
    <section class="hx-rotation-status" role="status" aria-label={t("devices-rotation-heading")}>
      <p>{t("devices-rotation-status", { date: props.until, updated: props.updated, total: props.total })}</p>
      <button type="button" class="hx-button hx-button--primary" onClick={props.onFinish}>{t("devices-rotation-finish")}</button>
    </section>
  );
}

export interface FriendDeviceNoticeProps {
  name: string;
  change: "removed" | "replaced" | "urgent";
}

export function FriendDeviceNotice(props: FriendDeviceNoticeProps) {
  const t = useT();
  const message = () => {
    switch (props.change) {
      case "removed": return t("devices-change-notice-removed", { name: props.name });
      case "replaced": return t("devices-change-notice-replaced", { name: props.name });
      case "urgent": return t("devices-change-notice-urgent", { name: props.name });
    }
  };
  return <p class="hx-device-change-notice" role="note">{message()}</p>;
}
