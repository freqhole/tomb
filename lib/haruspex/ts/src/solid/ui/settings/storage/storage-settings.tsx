import { createSignal, createUniqueId, For, Show } from "solid-js";
import { logger } from "../../../../log.js";
import { useT } from "../../i18n/context.jsx";
import { formatStorageBytes, StorageUsageBar } from "../../relays/storage-usage.jsx";

const log = logger("solid.settings.storage");

// needs: peer.storage
export type StorageReport = {
  totalBytes: number;
  capacityBytes?: number;
  kinds: readonly {
    kind: "profile" | "chat" | "apps" | "relay" | "backup" | "cache";
    bytes: number;
    chunks?: readonly {
      id: string;
      kind: "cached-avatars" | "old-chat" | "backup-bundle" | "held-items" | "caches";
      bytes: number;
    }[];
  }[];
};

/** without `onDelete` this is a read-only report and no chunk offers deletion. */
export function StorageSettings(props: {
  report: StorageReport;
  onDelete?: (id: string) => Promise<number>;
}) {
  const t = useT();
  const id = createUniqueId();
  const [confirmId, setConfirmId] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [freed, setFreed] = createSignal<number>();
  const [failed, setFailed] = createSignal(false);
  const triggers = new Map<string, HTMLButtonElement>();
  let cancelButton: HTMLButtonElement | undefined;
  let status: HTMLParagraphElement | undefined;
  const size = (bytes: number) => formatStorageBytes(bytes, t);
  const cancel = () => {
    const previous = confirmId();
    setConfirmId(undefined);
    setFailed(false);
    queueMicrotask(() => { if (previous) triggers.get(previous)?.focus(); });
  };
  const remove = async (id: string) => {
    const onDelete = props.onDelete;
    if (busy() || !onDelete) return;
    setBusy(true);
    setFailed(false);
    try {
      setFreed(await onDelete(id));
      triggers.delete(id);
      setConfirmId(undefined);
      queueMicrotask(() => status?.focus());
    } catch {
      log.error("delete", "storage deletion failed");
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return <section class="hx-storage" aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`}>{t("storage-title")}</h2>
    <div class="hx-storage__summary">
      <span class="hx-storage__summary-label">{t("storage-used-on-device")}</span>
      <strong class="hx-storage__total">{size(props.report.totalBytes)}</strong>
      <Show when={props.report.capacityBytes !== undefined}>
        <div class="hx-storage__usage">
          <StorageUsageBar used={props.report.totalBytes} allowed={props.report.capacityBytes} />
        </div>
      </Show>
    </div>
    <p class="hx-storage__detail">{t("storage-stored-data-note")}</p>
    <Show when={freed() !== undefined}><p ref={element => (status = element)} tabindex="-1" role="status" class="hx-storage__notice">{t("storage-freed", { size: size(freed()!) })}</p></Show>
    <Show when={failed()}><p role="alert" class="hx-storage__notice">{t("storage-delete-failed")}</p></Show>
    <h3 id={`${id}-breakdown`}>{t("storage-breakdown")}</h3>
    <ul class="hx-storage__list" aria-labelledby={`${id}-breakdown`}>
      <For each={props.report.kinds}>{entry => <li class="hx-storage__item">
        <div class="hx-storage__category">
          <strong>{t(`storage-kind-${entry.kind}`)}</strong>
          <span>{size(entry.bytes)}</span>
        </div>
        <For each={props.onDelete ? entry.chunks : undefined}>{chunk => <div class="hx-storage__chunk">
          <div class="hx-storage__chunk-copy">
            <Show when={entry.kind !== "backup" || chunk.kind !== "backup-bundle"}>
              <span>{t(`storage-chunk-${chunk.kind}`)}</span>
            </Show>
            <span class="hx-storage__detail">{t("storage-removable", { size: size(chunk.bytes) })}</span>
          </div>
          <Show when={confirmId() === chunk.id} fallback={
            <button ref={element => triggers.set(chunk.id, element)} type="button" class="hx-button hx-button--secondary" disabled={busy()}
              aria-label={t("storage-delete-label", { name: t(`storage-chunk-${chunk.kind}`) })}
              onClick={() => {
                setConfirmId(chunk.id);
                setFreed(undefined);
                setFailed(false);
                queueMicrotask(() => cancelButton?.focus());
              }}>
              {t("storage-delete")}
            </button>
          }>
            <div role="group" class="hx-storage__confirm"
              aria-label={t("storage-confirm-title", { name: t(`storage-chunk-${chunk.kind}`) })}>
              <p>{t("storage-confirm-detail", { name: t(`storage-chunk-${chunk.kind}`), size: size(chunk.bytes) })}</p>
              <div class="hx-actions">
                <button ref={element => (cancelButton = element)} type="button" class="hx-button hx-button--secondary" disabled={busy()} onClick={cancel}>{t("storage-cancel")}</button>
                <button type="button" class="hx-button hx-button--danger" disabled={busy()} onClick={() => void remove(chunk.id)}>{t("storage-confirm")}</button>
              </div>
            </div>
          </Show>
        </div>}</For>
      </li>}</For>
    </ul>
  </section>;
}
