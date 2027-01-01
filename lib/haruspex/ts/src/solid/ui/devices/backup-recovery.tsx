import { createSignal, Match, onMount, Show, Switch } from "solid-js";
import type { BackupRecoveryView } from "../../../panel/view-models/devices.js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { useT } from "../i18n/context.jsx";
import { Button } from "../primitives/index.js";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

/** shows a new recovery code once, or asks for a backup file and its recovery code. */
export function BackupRecovery(props: {
  model: BackupRecoveryView;
  onAction: (action: "saved" | "cancel") => void;
  onOpen: (file: Uint8Array, code: string) => void;
  onLookup?: (code: string) => void;
  busyLabel?: string;
  fileOptional?: boolean;
  /** `import` brings history into this identity; otherwise the file sets up this device. */
  purpose?: "restore" | "import";
}) {
  const t = useT();
  const [code, setCode] = createSignal("");
  const [scanning, setScanning] = createSignal(false);
  const [camera, setCamera] = createSignal(false);
  onMount(() => setCamera(typeof navigator.mediaDevices?.getUserMedia === "function"));
  const busy = () => props.model.status === "restoring";
  return (
    <section class="hx-flow" aria-label={t("devices-backup-region")}>
      <Switch>
        <Match when={props.model.status === "show-code" && props.model}>{model => <>
          <p><strong>{t("devices-backup-save-code")}</strong></p>
          <p>{t("devices-backup-same-thing")}</p>
          <PeerKeyDisplay value={model().code} kind="recovery" inlineQr />
          <p class="hx-flow-notice">{t("devices-backup-once")}</p>
          <div class="hx-actions">
            <Button variant="primary" onClick={() => props.onAction("saved")}>{t("devices-backup-saved-it")}</Button>
          </div>
        </>}</Match>
        <Match when={true}>
          <form onSubmit={event => {
            event.preventDefault();
            const file = (event.currentTarget.elements.namedItem("file") as HTMLInputElement).files?.[0];
            if (!code().trim() || busy()) return;
            if (file) void file.arrayBuffer().then(bytes => props.onOpen(new Uint8Array(bytes), code().trim()));
            else props.onLookup?.(code().trim());
          }}>
            <label>{t(props.fileOptional ? "devices-backup-file-optional" : "devices-backup-file")}
              <input type="file" name="file" required={!props.onLookup} disabled={busy()} />
            </label>
            <label>{t("devices-backup-code")}
              <input type="password" name="code" autocomplete="off" spellcheck={false} required disabled={busy()}
                value={code()} onInput={event => setCode(event.currentTarget.value)} />
            </label>
            <Show when={scanning()}>
              <PeerIdScanner instructions={t("devices-backup-scan-instructions")} parse={value => value || null}
                onClose={() => setScanning(false)} onScan={value => { setCode(value); setScanning(false); }} />
            </Show>
            <Show when={props.model.status === "restoring"}><p role="status">{props.busyLabel ?? t("devices-backup-opening")}</p></Show>
            <Show when={props.model.status === "restore-failed" && props.model}>{model => <p role="alert">{model().detail}</p>}</Show>
            <div class="hx-actions">
              <Button variant="secondary" onClick={() => props.onAction("cancel")}>{t("devices-backup-cancel")}</Button>
              <Show when={camera() && !scanning()}><Button variant="secondary" disabled={busy()} onClick={() => setScanning(true)}>{t("friends-add-scan")}</Button></Show>
              <Button variant="primary" type="submit" disabled={busy()}>{t(props.purpose === "import" ? "backup-import"
                : props.onLookup ? "devices-backup-find-or-open" : "devices-backup-open")}</Button>
            </div>
          </form>
        </Match>
      </Switch>
    </section>
  );
}
