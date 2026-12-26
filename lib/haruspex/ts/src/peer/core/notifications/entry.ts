import type { InboxEntry } from "../../../inbox/read-model/contracts.js";

type EntryFields = Omit<InboxEntry, "id" | "target" | "state" | "actions"> & Partial<Pick<InboxEntry, "state" | "actions">>;

export function entry(sourceId: string, fields: EntryFields, prefix: string = fields.kind, targetId = sourceId): InboxEntry {
  return { id: `${prefix}:${sourceId}`, state: "unread", actions: [], ...fields, target: { kind: fields.kind, id: targetId } };
}
