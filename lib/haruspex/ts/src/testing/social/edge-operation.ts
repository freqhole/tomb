/** the edge shape the shared fixture uses for a delta's friend-edge upsert: what both languages must agree on. */
export function edgeOperation(
  operations: readonly { readonly op: string; readonly record?: { readonly kind: string; readonly record: unknown } }[],
) {
  const found = operations.find((operation) =>
    operation.op === "upsert" && operation.record?.kind === "friend_edge"
  );
  if (found?.record === undefined) return null;
  const edge = found.record.record as {
    status: string;
    direction: string;
    rev: number;
    deleted_at: number | null;
  };
  return {
    status: edge.status,
    direction: edge.direction,
    rev: edge.rev,
    deleted: edge.deleted_at !== null,
  };
}
