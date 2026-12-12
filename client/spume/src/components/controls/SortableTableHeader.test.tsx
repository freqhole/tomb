// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { SortableTableHeader, type TableSortState } from "./SortableTableHeader";

let host: HTMLDivElement;
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  host?.remove();
});

it.each(["title", "added_at"])("cycles %s through asc, desc, and the default reset", (field) => {
  host = document.createElement("div");
  document.body.appendChild(host);
  const changed = vi.fn();
  dispose = render(() => {
    const [state, setState] = createSignal<TableSortState>();
    return (
      <table>
        <tfoot>
          <tr>
            <SortableTableHeader
              field={field}
              label={field}
              sortState={state()}
              onSortChange={(field, direction) => {
                changed(field, direction);
                setState(direction ? { field, direction } : undefined);
              }}
            />
          </tr>
        </tfoot>
      </table>
    );
  }, host);
  const button = host.querySelector("button");
  if (!button) throw new Error("missing sortable header");
  for (const direction of ["ascending", "descending", "none"]) {
    button.click();
    expect(host.querySelector("th")?.getAttribute("aria-sort")).toBe(direction);
  }
  expect(changed.mock.calls).toEqual([
    [field, "asc"],
    [field, "desc"],
    [field, null],
  ]);
  button.click();
  expect(changed).toHaveBeenLastCalledWith(field, "asc");
});
