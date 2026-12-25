import { createUniqueId, For, Show } from "solid-js";
import type { RelaySettingsView } from "../../../panel/view-models/settings.js";
import { useT } from "../i18n/context.jsx";
import { ToggleRow } from "./toggle-row.jsx";

export interface RelaySettingsProps extends RelaySettingsView {
  addValue: string; // needs: peer.relayList
  addError?: "empty" | "malformed"; // needs: peer.relayList
  removeConfirmId?: string; // needs: peer.relayList
  onHoldsForFriendsChange: (checked: boolean) => void; // needs: peer.relayPolicy
  onAddValueChange: (value: string) => void; // needs: peer.relayList
  onAdd: () => void; // needs: peer.relayList
  onRemove: (id: string) => void; // needs: peer.relayList
  onRemoveConfirm: (id: string) => void; // needs: peer.relayList
  onRemoveCancel: () => void; // needs: peer.relayList
}

export function RelaySettings(props: RelaySettingsProps) {
  const id = createUniqueId();
  const t = useT();
  return (
    <div class="hx-relay-settings">
      <ToggleRow
        label={t("settings-relay-hold")}
        description={t("settings-relay-hold-detail")}
        checked={props.holdsForFriends}
        onChange={props.onHoldsForFriendsChange}
      />
      <p class="hx-relay-settings__caps">
        {t("settings-relay-caps", props.caps)}{" "}
        {t("settings-relay-size", props.caps)}
      </p>
      <h4 id={`${id}-heading`}>{t("settings-relay-heading")}</h4>
      <Show when={props.relays.length} fallback={<p>{t("settings-relay-empty")}</p>}>
        <ul class="hx-relay-settings__list" aria-labelledby={`${id}-heading`}>
          <For each={props.relays}>{relay => (
            <li class="hx-relay-settings__row">
              <span class="hx-relay-settings__label">{relay.label}</span>
              <span>{t(`settings-relay-status-${relay.status}`)}</span>
              <Show
                when={props.removeConfirmId === relay.id}
                fallback={
                  <button type="button" class="hx-button hx-button--secondary" aria-label={t("settings-relay-remove-label", { name: relay.label })} onClick={() => props.onRemove(relay.id)}>
                    {t("settings-relay-remove")}
                  </button>
                }
              >
                <div role="group" class="hx-relay-settings__confirm" aria-label={t("settings-relay-remove-title", { name: relay.label })}>
                  <p>{t("settings-relay-remove-detail", { name: relay.label })}</p>
                  <div class="hx-actions">
                    <button type="button" class="hx-button hx-button--secondary" onClick={props.onRemoveCancel}>{t("settings-relay-remove-cancel")}</button>
                    <button type="button" class="hx-button hx-button--danger" onClick={() => props.onRemoveConfirm(relay.id)}>{t("settings-relay-remove-confirm")}</button>
                  </div>
                </div>
              </Show>
            </li>
          )}</For>
        </ul>
      </Show>
      <form class="hx-relay-settings__add" onSubmit={event => { event.preventDefault(); props.onAdd(); }}>
        <label for={`${id}-add`}>{t("settings-relay-add-label")}</label>
        <input
          id={`${id}-add`}
          class="hx-relay-settings__input"
          value={props.addValue}
          placeholder={t("settings-relay-add-placeholder")}
          aria-invalid={props.addError ? "true" : undefined}
          aria-describedby={props.addError ? `${id}-error` : undefined}
          onInput={event => props.onAddValueChange(event.currentTarget.value)}
        />
        <button type="submit" class="hx-button">{t("settings-relay-add")}</button>
        <Show when={props.addError}>{error => (
          <p id={`${id}-error`} role="alert" class="hx-relay-settings__error">{t(`settings-relay-add-${error()}`)}</p>
        )}</Show>
      </form>
    </div>
  );
}
