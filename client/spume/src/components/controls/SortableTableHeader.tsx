export type TableSortDirection = "asc" | "desc" | null;

export interface TableSortState<Field extends string = string> {
  field: Field;
  direction: TableSortDirection;
}

export function nextSortDirection<Field extends string>(
  field: Field,
  current?: TableSortState<Field>
): TableSortDirection {
  if (!current || current.field !== field || !current.direction) return "asc";
  return current.direction === "asc" ? "desc" : null;
}

export function sortIndicator<Field extends string>(
  field: Field,
  current?: TableSortState<Field>
): string {
  if (!current || current.field !== field || !current.direction) return "↕";
  return current.direction === "asc" ? "↑" : "↓";
}

export function SortableTableHeader<Field extends string>(props: {
  field: Field;
  label: string;
  sortState?: TableSortState<Field>;
  onSortChange?: (field: Field, direction: TableSortDirection) => void;
  class?: string;
}) {
  const direction = () =>
    props.sortState?.field === props.field ? props.sortState.direction : null;
  return (
    <th
      class={`px-2 py-2 font-medium ${props.class ?? ""}`}
      aria-sort={
        direction() === "asc" ? "ascending" : direction() === "desc" ? "descending" : "none"
      }
    >
      <button
        type="button"
        class="inline-flex items-center gap-1 hover:text-[var(--color-text-primary)] disabled:cursor-default"
        disabled={!props.onSortChange}
        onClick={() =>
          props.onSortChange?.(props.field, nextSortDirection(props.field, props.sortState))
        }
      >
        <span class="text-[10px]" aria-hidden="true">
          {sortIndicator(props.field, props.sortState)}
        </span>
        {props.label}
      </button>
    </th>
  );
}
