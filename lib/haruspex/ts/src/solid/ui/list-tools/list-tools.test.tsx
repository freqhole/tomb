// @vitest-environment jsdom

import { createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { CollapsibleSection } from "./collapsible-section.jsx";
import { FilterChips } from "./filter-chips.jsx";
import { ListSearch } from "./list-search.jsx";

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(view, host);
  return { host, dispose: () => { dispose(); host.remove(); } };
}

it("filters by typed text and clears from the button or escape, keeping focus in the field", () => {
  const [value, setValue] = createSignal("");
  const onInput = vi.fn(setValue);
  const { host, dispose } = mount(() => <ListSearch value={value()} onInput={onInput} label="search friends" />);
  try {
    const input = host.querySelector("input")!;
    expect(input.getAttribute("aria-label")).toBe("search friends");
    expect(host.querySelector("button")).toBeNull();
    input.value = "slu";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(value()).toBe("slu");
    const clear = host.querySelector("button")!;
    expect(clear.getAttribute("aria-label")).toBe("clear search");
    clear.click();
    expect(value()).toBe("");
    expect(document.activeElement).toBe(input);
    setValue("x");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onInput).toHaveBeenLastCalledWith("");
  } finally {
    dispose();
  }
});

it("selects one chip at a time, or several, and pressing a chosen chip again clears it", () => {
  const options = [{ value: "a", label: "alpha", count: 2 }, { value: "b", label: "beta" }] as const;
  const [selected, setSelected] = createSignal<("a" | "b")[]>([]);
  const [multiple, setMultiple] = createSignal(false);
  const { host, dispose } = mount(() => (
    <FilterChips label="filter" options={options} selected={selected()} multiple={multiple()} onChange={setSelected} />
  ));
  try {
    const [alpha, beta] = Array.from(host.querySelectorAll("button"));
    expect(host.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("filter");
    expect(alpha.textContent).toBe("alpha2");
    alpha.click();
    expect(selected()).toEqual(["a"]);
    expect(alpha.getAttribute("aria-pressed")).toBe("true");
    beta.click();
    expect(selected()).toEqual(["b"]);
    beta.click();
    expect(selected()).toEqual([]);
    setMultiple(true);
    alpha.click();
    beta.click();
    expect(selected()).toEqual(["a", "b"]);
    alpha.click();
    expect(selected()).toEqual(["b"]);
  } finally {
    dispose();
  }
});

it("renders nothing without options", () => {
  const { host, dispose } = mount(() => <FilterChips label="filter" options={[]} selected={[]} onChange={vi.fn()} />);
  expect(host.innerHTML).toBe("");
  dispose();
});

it("shows a heading with its count and reports toggles while the parent keeps the state", () => {
  const [open, setOpen] = createSignal(false);
  const { host, dispose } = mount(() => (
    <CollapsibleSection heading="offline" count={3} open={open()} onToggle={setOpen}><p>row</p></CollapsibleSection>
  ));
  try {
    const toggle = host.querySelector("button")!;
    expect(toggle.textContent).toBe("offline(3)");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("p")).toBeNull();
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("p")?.textContent).toBe("row");
  } finally {
    dispose();
  }
});
