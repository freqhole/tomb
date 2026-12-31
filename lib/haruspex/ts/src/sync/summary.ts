import type { SummaryItem, SyncItem } from "./messages.js";

export const itemKey = ({ kind, id }: SyncItem) => JSON.stringify([kind, id]);

function ahead(local: readonly SummaryItem[], remote: readonly SummaryItem[]): SyncItem[] {
  const held = new Map(remote.map((item) => [itemKey(item), item.hlc]));
  return local.flatMap(({ kind, id, hlc }) => {
    const other = held.get(itemKey({ kind, id }));
    // the envelope's max stamp alone cannot describe what the other replica knows per field.
    return other === undefined || hlc > other || kind === "own_profile" || kind === "peer_settings" ||
      kind === "chat_mute" || kind === "chat_clear" || kind === "device_appearance"
      ? [{ kind, id }] : [];
  });
}

export function diffSummary(local: readonly SummaryItem[], remote: readonly SummaryItem[]) {
  return { send: ahead(local, remote), want: ahead(remote, local) };
}
