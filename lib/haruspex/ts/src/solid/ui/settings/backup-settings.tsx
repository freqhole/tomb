import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { backupCatalogKey, backupFailure, type BackupReasonCode, type BackupRestored, type PeerBackup, type PrfUnavailable } from "../../../peer/backup.js";
import { BackupRecovery } from "../devices/backup-recovery.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { Button } from "../primitives/index.js";
import { Loading } from "../primitives/loading/index.js";

type ReasonKey<Code extends string> = Code extends `backup_${infer Rest}` ? ReasonKey<Rest>
  : Code extends `${infer Start}_${infer End}` ? `${Start}-${ReasonKey<End>}` : Code;

export function BackupSettings(props: {
  backup: PeerBackup;
  hubName?: (id: string) => string | undefined;
  usage?: { used: number; allowed: number; datasets: readonly { name: string; bytes: number }[] };
}) {
  const t = useT();
  const date = useDateFormatter();
  const [status, { mutate }] = createResource(() => props.backup.status().catch(() => backupFailure({ code: "failed" })));
  const [busy, setBusy] = createSignal(false);
  const [code, setCode] = createSignal<string>();
  const [copyStatus, setCopyStatus] = createSignal<string>();
  const [restoring, setRestoring] = createSignal(false);
  const [showDatasets, setShowDatasets] = createSignal(false);
  const [preview, setPreview] = createSignal<Pick<BackupRestored, "identityId" | "friends" | "generation">>();
  const [error, setError] = createSignal<string>();
  const explain = (reason: BackupReasonCode, prf?: PrfUnavailable) => {
    if (reason === "prf_unavailable") return t("backup-prf-unavailable", { reason: prf ?? "unknown" });
    return t(backupCatalogKey(reason) as `backup-${ReasonKey<typeof reason>}`);
  };
  const act = async (action: "enable" | "disable" | "rotate" | "restore", recoveryCode?: string) => {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action === "restore" && recoveryCode) {
        const result = await props.backup.restore(recoveryCode);
        if (!result.ok) setError(explain(result.reason, result.prf));
        else {
          const { identityId, friends, generation } = result.value;
          setPreview({ identityId, friends, generation });
          setRestoring(false);
        }
      } else if (action === "disable") {
        const result = await props.backup.disable();
        if (result.ok) mutate(result);
        else setError(explain(result.reason, result.prf));
      } else if (action === "enable" || action === "rotate") {
        const result = await props.backup[action]();
        if (!result.ok) setError(explain(result.reason, result.prf));
        else {
          mutate({ ok: true, value: result.value.status });
          setCode(result.value.recoveryCode ?? undefined);
          setCopyStatus(undefined);
        }
      }
    } catch {
      setError(t("backup-failed"));
    } finally {
      setBusy(false);
    }
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(t("backup-code-copied"));
    } catch {
      setCopyStatus(t("backup-code-copy-failed"));
    }
  };
  const current = () => {
    const result = status();
    return result?.ok ? result.value : undefined;
  };
  const title = () => {
    const state = current()?.state;
    if (state === "no_hub") return t("backup-state-no-hub");
    if (state === "opted_out") return t("backup-state-opted-out");
    return state && t(`backup-state-${state}`);
  };
  const start = () => { setError(undefined); setRestoring(true); };
  return <>
    <Show when={error() && !restoring()}>{text => <p role="alert">{text()}</p>}</Show>
    <Switch>
      <Match when={code()}>{value => <BackupRecovery previewOnly model={{ status: "show-code", code: value() }}
        onAction={() => setCode(undefined)} onCopy={value => void copy(value)} copyStatus={copyStatus()} onRestore={() => {}} />}</Match>
      <Match when={restoring()}><BackupRecovery previewOnly
        model={busy() ? { status: "restoring" } : error() ? { status: "restore-failed", detail: error()! } : { status: "restore" }}
        onAction={() => { setRestoring(false); setError(undefined); }} onCopy={() => {}} onRestore={value => void act("restore", value)} /></Match>
      <Match when={preview()}>{opened => <>
        <p role="status">{t("backup-preview-summary", opened())}</p>
        <p>{t("backup-preview-not-applied")}</p>
        <Button variant="ghost" onClick={() => setPreview(undefined)}>{t("backup-preview-close")}</Button>
      </>}</Match>
      <Match when={showDatasets() && props.usage}>{usage => <>
        <h3>{t("backup-datasets-title")}</h3>
        <ul><For each={usage().datasets}>{dataset => <li>{dataset.name}: {t("backup-bytes", { count: dataset.bytes })}</li>}</For></ul>
        <Button variant="ghost" onClick={() => setShowDatasets(false)}>{t("backup-datasets-back")}</Button>
      </>}</Match>
      <Match when={status.loading}><Loading variant="skeleton" rows={3} /></Match>
      <Match when={current()}>{value => <>
        <p role="status">{title()}</p>
        <Show when={value().hub}>{hub => <>
          <p>{t("backup-hub", { name: props.hubName?.(hub()) ?? hub() })}</p>
          <Show when={props.usage} fallback={<p>{t("backup-usage-unavailable")}</p>}>{usage => <>
            <label>
              {t("backup-usage", { used: usage().used, allowed: usage().allowed })}
              <progress max={Math.max(1, usage().allowed)} value={Math.min(usage().used, Math.max(1, usage().allowed))} />
            </label>
            <Button variant="ghost" onClick={() => setShowDatasets(true)}>{t("backup-datasets-open")}</Button>
          </>}</Show>
        </>}</Show>
        <Show when={value().lastOkAt !== null}><p>{t("backup-last-ok", { when: date(value().lastOkAt) })}</p></Show>
        <Show when={value().pending}><p>{t("backup-pending")}</p></Show>
        <Show when={value().reason}>{reason => {
          const failure = reason();
          return <p>{explain(failure.code, failure.code === "prf_unavailable" ? failure.reason : undefined)}</p>;
        }}</Show>
        <p>{t("backup-no-recovery")}</p>
        <div class="hx-actions">
          <Button disabled={busy()} onClick={start}>{t("devices-backup-open-restore")}</Button>
          <Show when={value().state === "on"} fallback={
            <Button disabled={busy() || value().state === "no_hub"} onClick={() => void act("enable")}>{t("devices-backup-create")}</Button>
          }>
            <Button disabled={busy()} onClick={() => void act("disable")}>{t("backup-disable")}</Button>
            <Button disabled={busy()} onClick={() => void act("rotate")}>{t("backup-rotate")}</Button>
          </Show>
        </div>
      </>}</Match>
      <Match when={status()}>{result => {
        const value = result();
        return !value.ok && <p role="alert">{explain(value.reason, "prf" in value ? value.prf : undefined)}</p>;
      }}</Match>
    </Switch>
  </>;
}
