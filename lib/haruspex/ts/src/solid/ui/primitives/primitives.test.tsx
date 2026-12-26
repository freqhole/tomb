// @vitest-environment jsdom

import { createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { BadgeCount, Button, Loading, TextField } from "./index.js";

let dispose: (() => void) | undefined;
function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const unmount = render(view, host);
  dispose = () => { unmount(); host.remove(); };
  return host;
}

afterEach(() => dispose?.());

it("blocks form submissions during loading without moving focus", () => {
  const [busy, setBusy] = createSignal(false);
  const submit = vi.fn((event: SubmitEvent) => event.preventDefault());
  const host = mount(() => <form onSubmit={submit}><Button loading={busy()} type="submit">save</Button></form>);
  const button = host.querySelector("button")!;
  button.focus();
  setBusy(true);
  button.click();
  expect(submit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("aria-busy")).toBe("true");
  setBusy(false);
  button.click();
  expect(submit).toHaveBeenCalledOnce();
  expect(button.hasAttribute("aria-busy")).toBe(false);
});

it("shows nothing for 150 ms, then renders inline or skeleton loading", () => {
  vi.useFakeTimers();
  const host = mount(() => <><Loading /><Loading variant="skeleton" rows={4} /></>);
  expect(host.querySelector('[data-hxp="loading"]')).toBeNull();
  vi.advanceTimersByTime(150);
  expect(host.querySelectorAll('[data-hxp="loading"][data-variant="inline"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-hxp="loading"][data-variant="skeleton"] > span')).toHaveLength(4);
  vi.useRealTimers();
});

it("caps badge count visually but exposes the exact count and hides zero", () => {
  const [count, setCount] = createSignal(102);
  const [max, setMax] = createSignal<number>();
  const host = mount(() => <BadgeCount count={count()} max={max()}><button>inbox</button></BadgeCount>);
  const visible = () => host.querySelector("[aria-hidden]")?.textContent?.replace(/\p{Cf}/gu, "");
  expect(visible()).toBe("99+");
  expect(host.querySelector("[data-visually-hidden]")?.textContent).toContain("102");
  setMax(4);
  expect(visible()).toBe("4+");
  setCount(0);
  expect(host.querySelector("[data-count]")).toBeNull();
  expect(host.querySelector("button")).not.toBeNull();
});

it("links the label and error while preserving an existing description", () => {
  const [error, setError] = createSignal<string>();
  const host = mount(() => <TextField id="name" label="name" error={error()} aria-describedby="help" />);
  const input = host.querySelector("input")!;
  expect(host.querySelector("label")?.control).toBe(input);
  setError("name is required");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")).toBe("help name-error");
  expect(host.querySelector("#name-error")?.textContent).toBe("name is required");
  setError(undefined);
  expect(input.getAttribute("aria-describedby")).toBe("help");
  expect(host.querySelector("#name-error")).toBeNull();
});
