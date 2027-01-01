import { createSignal, For, onCleanup, Show } from "solid-js";
import { logger } from "../../../../log.js";
import type { NotificationControls, NotificationPreferences } from "../../../../sounds/sounds.js";
import { useT } from "../../i18n/context.jsx";
import { ToggleRow } from "../toggle-row.jsx";

const log = logger("solid.settings.notifications");

export function NotificationSettings(props: { controls: NotificationControls }) {
  const t = useT();
  const [revision, refresh] = createSignal(0);
  const [failed, setFailed] = createSignal(false);
  onCleanup(props.controls.subscribe(() => refresh(value => value + 1)));
  const preferences = () => { revision(); return props.controls.read(); };
  const labels = {
    friendOnline: "settings-notifications-friend-online",
    notification: "settings-notifications-new-notification",
    chatMessage: "settings-notifications-new-chat-message",
  } as const;
  const update = (key: keyof NotificationPreferences, checked: boolean) => {
    try {
      props.controls.update({ [key]: checked });
      setFailed(false);
    } catch {
      log.error("preferences-save", "notification preferences failed");
      setFailed(true);
    }
  };
  return <div class="hx-settings">
    <Show when={failed()}><p role="alert">{t("panel-command-failed")}</p></Show>
    <ToggleRow label={t("settings-notifications-enabled")} checked={preferences().enabled}
      onChange={checked => update("enabled", checked)} />
    <ToggleRow label={t("settings-notifications-chats")} checked={preferences().chats}
      disabled={!preferences().enabled} onChange={checked => update("chats", checked)} />
    <h3 class="hx-settings__section-heading">{t("settings-notifications-sounds")}</h3>
    <ul class="hx-settings__toggles">
      <For each={["friendOnline", "notification", "chatMessage"] as const}>{key => <li><ToggleRow label={t(labels[key])} checked={preferences()[key]}
        disabled={!preferences().enabled} onChange={checked => update(key, checked)} /></li>}</For>
    </ul>
  </div>;
}
