import { Match, Show, Switch } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";

export function BackupRecovery(props: {
  model: BackupRecoveryView;
  onAction: (action: "create" | "saved" | "open-restore" | "cancel-restore") => void;
  onCopy: (code: string) => void;
  onRestore: (code: string) => void;
  copyStatus?: string;
}) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("devices-backup-region")}>
      <h2>{t("devices-backup-title")}</h2>
      <Switch>
        <Match when={props.model.status === "missing" || props.model.status === "create-failed"}>
          <p>{t("devices-backup-intro")}</p>
          <p class="hx-flow-notice">{t("devices-backup-warning")}</p>
          <Show when={props.model.status === "create-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
          <div class="hx-flow__actions">
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("create")}>{t("devices-backup-create")}</button>
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("open-restore")}>{t("devices-backup-open-restore")}</button>
          </div>
        </Match>
        <Match when={props.model.status === "creating"}><p role="status">{t("devices-backup-creating")}</p></Match>
        <Match when={props.model.status === "show-code" && props.model}>{model => (
          <>
            <p>{t("devices-backup-save-code")}</p>
            <code class="hx-device-code">{model().code}</code>
            <div class="hx-flow__actions">
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onCopy(model().code)}>{t("devices-backup-copy")}</button>
              <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("saved")}>{t("devices-backup-saved-it")}</button>
            </div>
            <Show when={props.copyStatus}><p role="status">{props.copyStatus}</p></Show>
          </>
        )}</Match>
        <Match when={props.model.status === "saved"}><p role="status">{t("devices-backup-saved")}</p></Match>
        <Match when={props.model.status === "restore" || props.model.status === "restore-failed"}>
          <p>{t("devices-backup-restore-intro")}</p>
          <Show when={props.model.status === "restore-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
          <form onSubmit={event => {
            event.preventDefault();
            const code = new FormData(event.currentTarget).get("code");
            if (typeof code === "string" && code.trim()) {
              event.currentTarget.reset();
              props.onRestore(code.trim());
            }
          }}>
            <label>{t("devices-backup-code")}
              <input type="password" name="code" autocomplete="off" spellcheck={false} required pattern={".*\\S.*"} />
            </label>
            <div class="hx-flow__actions">
              <button type="submit" class="hx-button hx-button--primary">{t("devices-backup-restore")}</button>
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-restore")}>{t("devices-backup-cancel")}</button>
            </div>
          </form>
        </Match>
        <Match when={props.model.status === "restoring"}><p role="status">{t("devices-backup-restoring")}</p></Match>
        <Match when={props.model.status === "restored"}><p role="status">{t("devices-backup-restored")}</p></Match>
      </Switch>
    </section>
  );
}
