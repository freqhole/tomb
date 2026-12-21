import { Show } from "solid-js";
import { joinClasses } from "../join-classes.js";

export type BackupStatus = "idle" | "exporting" | "exported" | "failed";

export type BackupRowTranslate = (key: "title" | "detail" | "export" | "exporting" | "exported" | "failed") => string;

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
  translate: BackupRowTranslate;
  onExport: () => void;
  class?: string;
  classes?: BackupRowClasses;
}

export function BackupRow(props: BackupRowProps) {
  const status = () => props.status ?? "idle";
  const statusText = () => {
    const current = status();
    return current === "idle" ? "" : props.translate(current);
  };
  return (
    <div class={joinClasses("hx-backup-row", props.classes?.root, props.class)} data-status={status()}>
      <div class={joinClasses("hx-backup-row__copy", props.classes?.copy)}>
        <strong class={joinClasses("hx-backup-row__title", props.classes?.title)}>{props.translate("title")}</strong>
        <span class={joinClasses("hx-backup-row__detail", props.classes?.detail)}>{props.translate("detail")}</span>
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
        {props.translate("export")}
      </button>
      <p role="status" class={joinClasses("hx-backup-row__status", props.classes?.status)}>{statusText()}</p>
    </div>
  );
}
