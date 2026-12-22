// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { defaultUiTranslator as t } from "../../../i18n/index.js";
import { PresenceAudienceChoice } from "./presence-audience-choice.jsx";
import { ReachabilityChoice } from "./reachability-choice.jsx";
import { RelaySettings, type RelaySettingsProps } from "./relay-settings.jsx";

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(view, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

const relayProps = (): RelaySettingsProps => ({
  holdsForFriends: true,
  caps: { items: 1000, perPeer: 50, bytes: 16384, days: 60 },
  relays: [
    { id: "friend", label: "friend relay", status: "online" },
    { id: "offline", label: "offline relay", status: "offline" },
    { id: "unknown", label: "abcd...1234", status: "unknown" },
  ],
  addValue: "",
  onHoldsForFriendsChange: vi.fn(),
  onAddValueChange: vi.fn(),
  onAdd: vi.fn(),
  onRemove: vi.fn(),
  onRemoveConfirm: vi.fn(),
  onRemoveCancel: vi.fn(),
});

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

  it.each([true, false])("shows the holding policy %s and sends the flipped value", holdsForFriends => {
    const props = relayProps();
    const { host, dispose } = mount(() => <RelaySettings {...props} holdsForFriends={holdsForFriends} />);
    try {
      expect(host.textContent).toContain(t("settings-relay-caps", props.caps));
      expect(host.textContent).toContain(t("settings-relay-size", props.caps));
      const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe(String(holdsForFriends));
      toggle.click();
      expect(props.onHoldsForFriendsChange).toHaveBeenCalledWith(!holdsForFriends);
    } finally {
      dispose();
    }
  });

  it.each([0, 1, 3])("shows %i relays, statuses and the empty state only when empty", count => {
    const props = relayProps();
    const relays = props.relays.slice(0, count);
    const { host, dispose } = mount(() => <RelaySettings {...props} relays={relays} />);
    try {
      expect(host.querySelectorAll("li")).toHaveLength(count);
      expect(host.textContent?.includes(t("settings-relay-empty"))).toBe(count === 0);
      for (const relay of relays) {
        expect(host.textContent).toContain(relay.label);
        expect(host.textContent).toContain(t(`settings-relay-status-${relay.status}`));
      }
      if (count) {
        host.querySelector<HTMLButtonElement>("li button")!.click();
        expect(props.onRemove).toHaveBeenCalledWith(relays[0].id);
        expect(props.onRemoveConfirm).not.toHaveBeenCalled();
      }
    } finally {
      dispose();
    }
  });

  it.each(["empty", "malformed"] as const)("shows the host's %s validation error with an accessible input", addError => {
    const { host, dispose } = mount(() => <RelaySettings {...relayProps()} addError={addError} />);
    try {
      const input = host.querySelector("input")!;
      const error = host.querySelector('[role="alert"]')!;
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBe(error.id);
      expect(error.textContent).toBe(t(`settings-relay-add-${addError}`));
      expect(host.querySelector("label")?.htmlFor).toBe(input.id);
    } finally {
      dispose();
    }
  });

  it("reports draft input and submission without validating or storing it", () => {
    const props = relayProps();
    const { host, dispose } = mount(() => <RelaySettings {...props} />);
    try {
      const input = host.querySelector("input")!;
      input.value = "invite-from-host";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(props.onAddValueChange).toHaveBeenCalledWith("invite-from-host");
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(props.onAdd).toHaveBeenCalledOnce();
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("confirms or cancels removing only the selected relay", () => {
    const props = relayProps();
    const { host, dispose } = mount(() => <RelaySettings {...props} removeConfirmId="friend" />);
    try {
      const group = host.querySelector('[role="group"]')!;
      const buttons = group.querySelectorAll<HTMLButtonElement>("button");
      buttons[1].click();
      expect(props.onRemoveCancel).toHaveBeenCalledOnce();
      expect(props.onRemoveConfirm).not.toHaveBeenCalled();
      buttons[0].click();
      expect(props.onRemoveConfirm).toHaveBeenCalledWith("friend");
      expect(host.querySelectorAll('[role="group"]')).toHaveLength(1);
    } finally {
      dispose();
    }
  });
});
