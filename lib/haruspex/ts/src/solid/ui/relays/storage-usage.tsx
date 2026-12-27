import { createUniqueId, For, Show } from "solid-js";
import type { UiTranslator } from "../../../i18n/index.js";
import { useT } from "../i18n/context.jsx";

export interface StorageUsage {
  used: number;
  allowed?: number;
  datasets: readonly { name: string; bytes: number }[];
}

export interface StorageUsageBarProps {
  used: number;
  /** undefined when the storage class has no limit. */
  allowed?: number;
  label?: string;
}

export function formatStorageBytes(bytes: number, t: UiTranslator): string {
  const units = ["b", "kib", "mib", "gib", "tib"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (Math.round(value * 10) / 10 >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return t(`storage-size-${units[unit]}`, { value: Math.round(value * 10) / 10 });
}

export function StorageUsageBar(props: StorageUsageBarProps) {
  const t = useT();
  const id = createUniqueId();
  return <Show when={props.allowed !== undefined}
    fallback={<p class="hx-storage-usage">{props.label ?? t("storage-usage-unlimited", { used: formatStorageBytes(props.used, t) })}</p>}>
    <div class="hx-storage-usage">
      <span id={id}>{props.label ?? t("storage-usage", { used: formatStorageBytes(props.used, t), allowed: formatStorageBytes(props.allowed!, t) })}</span>
      <progress aria-labelledby={id} max={Math.max(1, props.allowed!)} value={Math.min(props.used, Math.max(1, props.allowed!))} />
    </div>
  </Show>;
}

export function StorageDatasetSizes(props: Pick<StorageUsage, "datasets">) {
  const t = useT();
  return <ul class="hx-storage-usage__datasets">
    <For each={props.datasets}>{dataset => <li><span>{dataset.name}</span><span>{formatStorageBytes(dataset.bytes, t)}</span></li>}</For>
  </ul>;
}
