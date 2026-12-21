import { Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type BackupStatus = "idle" | "exporting" | "exported" | "failed";

export interface BackupRowClasses {
  root?: string;
  copy?: string;
  title?: string;
  detail?: string;
  last?: string;
  action?: string;
  status?: string;
}

export interface BackupRowProps {
  status?: BackupStatus;
  lastExportLabel?: string;
  onExport: () => void;
  class?: string;
  classes?: BackupRowClasses;
}

export function BackupRow(props: BackupRowProps) {
  const t = useT();
  const status = () => props.status ?? "idle";
  const statusText = () => {
    const current = status();
    return current === "idle" ? "" : t(`settings-backup-${current}`);
  };
  return (
    <div class={joinClasses("hx-backup-row", props.classes?.root, props.class)} data-status={status()}>
      <div class={joinClasses("hx-backup-row__copy", props.classes?.copy)}>
        <strong class={joinClasses("hx-backup-row__title", props.classes?.title)}>{t("settings-backup-title")}</strong>
        <span class={joinClasses("hx-backup-row__detail", props.classes?.detail)}>{t("settings-backup-detail")}</span>
        <Show when={props.lastExportLabel}>
          <span class={joinClasses("hx-backup-row__last", props.classes?.last)}>{props.lastExportLabel}</span>
        </Show>
      </div>
      <button
        type="button"
        class={joinClasses("hx-button", "hx-button--secondary", props.classes?.action)}
        disabled={status() === "exporting"}
        onClick={() => props.onExport()}
      >
        {t("settings-backup-export")}
      </button>
      <p role="status" class={joinClasses("hx-backup-row__status", props.classes?.status)}>{statusText()}</p>
    </div>
  );
}
