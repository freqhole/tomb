// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { defaultUiTranslator as t } from "../../../i18n/index.js";
import { PresenceAudienceChoice } from "./presence-audience-choice.jsx";
import { ReachabilityChoice } from "./reachability-choice.jsx";

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(view, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

describe("network settings", () => {
  it.each([
    ["open", 0], ["friends", 0], ["nobody", 1], ["nobody", 0],
  ] as const)("shows reachability %s with %i relays and reports changes", (value, relayCount) => {
    const onChange = vi.fn();
    const { host, dispose } = mount(() => <ReachabilityChoice value={value} relayCount={relayCount} onChange={onChange} />);
    try {
      const selected = host.querySelector('[aria-checked="true"]');
      expect(selected?.textContent).toBe(t(`settings-reachability-${value}`));
      expect(host.textContent).toContain(t(`settings-reachability-${value}-detail`));
      const note = host.querySelector('[role="note"]');
      expect(Boolean(note)).toBe(value === "nobody");
      if (value === "nobody") {
        expect(note?.textContent).toContain(t("settings-reachability-nobody-warning"));
        expect(Boolean(note?.querySelector("strong"))).toBe(relayCount === 0);
      }
      const next = host.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')!;
      next.click();
      expect(onChange).toHaveBeenCalledWith(value === "open" ? "friends" : "open");
      expect(selected?.getAttribute("aria-checked")).toBe("true");
    } finally {
      dispose();
    }
  });

  it.each(["friends", "everyone", "nobody"] as const)("shows presence audience %s without offering network", value => {
    const onChange = vi.fn();
    const { host, dispose } = mount(() => <PresenceAudienceChoice value={value} onChange={onChange} />);
    try {
      const radios = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(radios.map(radio => radio.textContent)).toEqual(["friends", "everyone", "nobody"]);
      expect(host.querySelector('[aria-checked="true"]')?.textContent).toBe(value);
      expect(host.textContent).toContain(t(`settings-presence-${value}-detail`));
      radios.find(radio => radio.textContent !== value)!.click();
      expect(onChange).toHaveBeenCalledWith(value === "friends" ? "everyone" : "friends");
    } finally {
      dispose();
    }
  });
});
