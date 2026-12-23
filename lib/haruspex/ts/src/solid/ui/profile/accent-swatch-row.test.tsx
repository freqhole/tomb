// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { AccentSwatchRow } from "./accent-swatch-row.jsx";

describe("accent swatch row", () => {
  it("marks the selected swatch and reports picks", () => {
    const onSelect = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <AccentSwatchRow
        label="accent"
        allowNone
        options={[{ value: "pink", label: "pink", tone: "pink" }, { value: "blue", label: "blue", tone: "blue" }]}
        selected="pink"
        onSelect={onSelect}
      />
    ), host);
    try {
      const radios = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(radios.map(radio => [radio.getAttribute("aria-label"), radio.getAttribute("aria-checked")])).toEqual([
        ["no accent", "false"], ["pink", "true"], ["blue", "false"],
      ]);
      expect(radios.map(radio => radio.title)).toEqual(["no accent", "pink", "blue"]);
      radios[2]?.click();
      radios[0]?.click();
      expect(onSelect.mock.calls).toEqual([["blue"], [""]]);
    } finally {
      dispose();
      host.remove();
    }
  });
});
