import { Match, Show, Switch } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";
import { useT } from "../i18n/context.jsx";
import { Loading } from "../primitives/loading/index.js";
import { CopyButton } from "../shared/copy-button.jsx";

export function BackupRecovery(props: {
  model: BackupRecoveryView;
  onAction: (action: "create" | "saved" | "open-restore" | "cancel-restore") => void;
  /** called once the recovery code is on the clipboard. */
  onCopy?: (code: string) => void;
  onRestore: (code: string) => void;
  /** open a backup for review without applying it. */
  previewOnly?: boolean;
}) {
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("devices-backup-region")}>
      <Show when={!props.previewOnly}><h2>{t("devices-backup-title")}</h2></Show>
      <Switch>
        <Match when={props.model.status === "missing" || props.model.status === "create-failed"}>
          <p>{t("devices-backup-intro")}</p>
          <p class="hx-flow-notice">{t("devices-backup-warning")}</p>
          <Show when={props.model.status === "create-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
          <div class="hx-actions">
            <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("open-restore")}>{t("devices-backup-open-restore")}</button>
            <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("create")}>{t("devices-backup-create")}</button>
          </div>
        </Match>
        <Match when={props.model.status === "creating"}><p role="status">{t("devices-backup-creating")}</p></Match>
        <Match when={props.model.status === "show-code" && props.model}>{model => (
          <>
            <p>{t("devices-backup-save-code")}</p>
            <code class="hx-device-code">{model().code}</code>
            <div class="hx-actions">
              <CopyButton value={model().code} label={t("devices-backup-copy")} failed={t("backup-code-copy-failed")} onCopied={code => props.onCopy?.(code)} />
              <button type="button" class="hx-button hx-button--primary" onClick={() => props.onAction("saved")}>{t("devices-backup-saved-it")}</button>
            </div>
          </>
        )}</Match>
        <Match when={props.model.status === "saved"}><p role="status">{t("devices-backup-saved")}</p></Match>
        <Match when={props.model.status === "restore" || props.model.status === "restore-failed"}>
          <p>{t(props.previewOnly ? "backup-preview-intro" : "devices-backup-restore-intro")}</p>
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
            <div class="hx-actions">
              <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onAction("cancel-restore")}>{t("devices-backup-cancel")}</button>
              <button type="submit" class="hx-button hx-button--primary">{t(props.previewOnly ? "backup-preview-open" : "devices-backup-restore")}</button>
            </div>
          </form>
        </Match>
        <Match when={props.model.status === "restoring"}><Show when={props.previewOnly} fallback={<p role="status">{t("devices-backup-restoring")}</p>}><Loading /></Show></Match>
        <Match when={props.model.status === "restored"}><p role="status">{t("devices-backup-restored")}</p></Match>
      </Switch>
    </section>
  );
}
