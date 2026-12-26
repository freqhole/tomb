// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { makeLychgateAccountState } from "../../../testing/doubles/group-doubles.js";
import { HxGroupPanel } from "./group-panel.jsx";

describe("HxGroupPanel", () => {
  it("wraps the panel in the default class plus the caller class", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxGroupPanel state={makeLychgateAccountState()} class="caller" />, host);
    const root = host.firstElementChild;
    expect(root?.classList.contains("hx-group-panel")).toBe(true);
    expect(root?.classList.contains("caller")).toBe(true);
    expect(root?.querySelector("section")).not.toBeNull();
    expect(root?.querySelector('[role="alert"]')).toBeNull();
    dispose();
  });

  it("shows, suppresses, and clears the state error without blocking the create form", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const [error, setError] = createSignal<string | null>(null);
    const [showError, setShowError] = createSignal<boolean>();
    const createGroup = vi.fn(async () => {});
    const state = { ...makeLychgateAccountState({}, { createGroup }), error };
    const dispose = render(() => (
      <HxGroupPanel
        state={state}
        showError={showError()}
        classes={{ section: "custom-section", error: "custom-error" }}
      />
    ), host);

    expect(host.querySelector("section.hx-group-panel__section.custom-section")).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    setError("hub is offline");
    expect(host.querySelector('[role="alert"].hx-group-panel__error.custom-error')?.textContent)
      .toBe("hub is offline");

    const input = host.querySelector("input")!;
    input.value = "new group";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(createGroup).toHaveBeenCalledWith("new group");
    setShowError(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    setShowError(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("hub is offline");
    setError(null);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    dispose();
    host.remove();
  });
});
