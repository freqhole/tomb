import { createResource, createSignal, Match, Show, Switch } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";
import {
  backupCatalogKey, type BackupFile, type BackupImported, type BackupReasonCode, type BackupResult, type BackupScope, type PeerBackup,
} from "../../../peer/backup.js";
import { BackupRecovery } from "../devices/backup-recovery.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { Button } from "../primitives/index.js";
import { SegmentedChoice } from "./segmented-choice.jsx";

type ReasonKey<Code extends string> = Code extends `backup_${infer Rest}` ? ReasonKey<Rest>
  : Code extends `${infer Start}_${infer End}` ? `${Start}-${ReasonKey<End>}` : Code;

// the import refuses a file of another identity as `bundle_invalid` with this detail.

/** hands the file to the browser; starting a download is not proof that it was kept. */
function download(file: BackupFile) {
  const url = URL.createObjectURL(new Blob([file.bytes as Uint8Array<ArrayBuffer>]));
  const link = document.createElement("a");
  link.href = url;
  link.download = `haruspex-${file.scope}-${new Date().toISOString().slice(0, 10)}.haruspex-backup`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url));
}

/** a backup file and its recovery code; also imports a file's history into this identity. */
export function BackupSettings(props: {
  backup: PeerBackup;
  /** opens the existing erase screen, for a file of another account. */
  onErase?: () => void;
  onSave?: (file: BackupFile) => void;
}) {
  const t = useT();
  const date = useDateFormatter();
  const [recovery, { refetch }] = createResource(async () => {
    try {
      const result = await props.backup.recoveryCode();
      return result.ok ? result.value : undefined;
    } catch {
      return undefined;
    }
  });
  const [scope, setScope] = createSignal<BackupScope>("full");
  const [busy, setBusy] = createSignal<"download" | "code">();
  const [saved, setSaved] = createSignal<BackupFile>();
  const [code, setCode] = createSignal<string>();
  const [importing, setImporting] = createSignal<BackupRecoveryView>();
  const [imported, setImported] = createSignal<BackupImported>();
  const [otherAccount, setOtherAccount] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const explain = (reason: BackupReasonCode) => t(backupCatalogKey(reason) as `backup-${ReasonKey<typeof reason>}`);
  const act = async <T,>(kind: "download" | "code", work: () => Promise<BackupResult<T>>, done: (value: T) => void) => {
    if (busy()) return;
    setBusy(kind);
    setError(undefined);
    try {
      const result = await work();
      if (result.ok) done(result.value);
      else setError(explain(result.reason));
    } catch {
      setError(t("backup-failed"));
    } finally {
      setBusy(undefined);
      void refetch();
    }
  };
  const save = () => act("download", () => props.backup.exportFile(scope()), file => {
    (props.onSave ?? download)(file);
    setSaved(file);
    setCode(file.recoveryCode ?? undefined);
  });
  const open = async (bytes: Uint8Array, text: string) => {
    setImporting({ status: "restoring" });
    setOtherAccount(false);
    try {
      const result = await props.backup.importFile(bytes, text);
      if (result.ok) {
        setImported(result.value);
        setImporting(undefined);
      } else {
        setOtherAccount(result.reason === "wrong_account");
        setImporting({ status: "restore-failed", detail: explain(result.reason) });
      }
    } catch {
      setImporting({ status: "restore-failed", detail: t("backup-failed") });
    }
  };
  const codeLine = () => {
    const state = recovery();
    if (!state) return undefined;
    if (state.state === "armed") return state.addedAt === null ? undefined : t("backup-code-armed", { when: date(state.addedAt) });
    return t(`backup-code-${state.state}`);
  };
  const oldCode = () => recovery()?.stale || recovery()?.state === "removed" || recovery()?.state === "used";
  return (
    <Switch>
      <Match when={code()}>{value => <BackupRecovery model={{ status: "show-code", code: value() }} onAction={() => setCode(undefined)} onOpen={() => {}} />}</Match>
      <Match when={importing()}>{model => <>
        <p>{t("backup-import-linked")}</p>
        <BackupRecovery purpose="import" model={model()} onOpen={(bytes, text) => void open(bytes, text)}
          onAction={() => { setImporting(undefined); setOtherAccount(false); }} />
        <Show when={otherAccount() && props.onErase}>
          <div class="hx-actions"><Button variant="danger" onClick={() => props.onErase?.()}>{t("settings-danger-erase-action")}</Button></div>
        </Show>
      </>}</Match>
      <Match when={true}>
        <section class="hx-flow" aria-label={t("devices-backup-region")}>
          <SegmentedChoice label={t("backup-size")} value={scope()} onChange={setScope} disabled={!!busy()} options={[
            { value: "small", label: t("backup-size-small"), detail: t("backup-size-small-detail") },
            { value: "full", label: t("backup-size-full"), detail: t("backup-size-full-detail") },
          ]} />
          <p>{t("backup-size-both")}</p>
          <p>{t("backup-private")}</p>
          <p class="hx-hint">{t("backup-file-saved")}</p>
          <Show when={busy() === "download"}><p role="status">{t("backup-downloading")}</p></Show>
          <Show when={error()}>{text => <p role="alert">{text()}</p>}</Show>
          <Show when={saved()}>{file => <>
            <p role="status">{t("backup-downloaded")}</p>
            <Show when={file().summary.avatar === "missing"}><p>{t("backup-avatar-missing")}</p></Show>
          </>}</Show>
          <Show when={imported()}>{result => <div role="status">
            <p>{result().messages ? t("backup-imported", { messages: result().messages, threads: result().threads }) : t("backup-no-history")}</p>
            <Show when={result().skipped.length}>{count => <p>{t("backup-skipped", { count: count() })}</p>}</Show>
          </div>}</Show>
          <h3>{t("devices-recovery-code")}</h3>
          <Show when={codeLine()}>{line => <p>{line()}</p>}</Show>
          <Show when={recovery()?.stale}><p class="hx-flow-notice">{t("backup-code-stale")}</p></Show>
          <Show when={oldCode()}><p>{t("backup-code-old-files")}</p></Show>
          <div class="hx-actions">
            <Button variant="primary" disabled={!!busy()} onClick={() => void save()}>{t("backup-download")}</Button>
            <Button disabled={!!busy()} onClick={() => void act("code", () => props.backup.newRecoveryCode(), setCode)}>{t("backup-code-new")}</Button>
            <Show when={recovery()?.state === "armed"}>
              <Button disabled={!!busy()} onClick={() => void act("code", () => props.backup.revokeRecoveryCode(), () => {})}>{t("devices-recovery-code-remove")}</Button>
            </Show>
            <Button disabled={!!busy()} onClick={() => { setImported(undefined); setImporting({ status: "restore" }); }}>{t("backup-import")}</Button>
          </div>
        </section>
      </Match>
    </Switch>
  );
}
