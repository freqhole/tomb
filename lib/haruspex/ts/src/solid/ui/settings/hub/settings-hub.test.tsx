// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { SettingsHub, type SettingsHubProps } from "./settings-hub.jsx";

type SettingsModeProps = Extract<SettingsHubProps, { mode?: "settings" }>;

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(view, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

function settingsProps(overrides: Partial<SettingsModeProps> = {}): SettingsModeProps {
  return {
    mode: "settings",
    screen: null,
    onScreenChange: vi.fn(),
    reachability: { value: "friends", onChange: vi.fn() },
    presence: { value: "friends", onChange: vi.fn() },
    requests: { value: "allowed", onChange: vi.fn() },
    ...overrides,
  };
}

describe("settings hub", () => {
  it("shows a grouped list with current values, scope tags and tour ids", () => {
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps()} />);
    try {
      expect(host.querySelectorAll("[data-settings-row]")).toHaveLength(7);
      expect(host.querySelectorAll("[data-tour^='settings-']")).toHaveLength(7);
      expect(host.textContent).toContain("who can reach this device");
      expect(host.textContent).toContain("this device only");
      expect(host.textContent).toContain("all your devices");
      expect(host.textContent).toContain("allowed");
      expect(host.querySelector(".hx-settings-hub__danger-group")).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("keeps friend requests disabled with the reason when this device is set to nobody", () => {
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps({
      reachability: { value: "nobody", onChange: vi.fn() },
    })} />);
    try {
      const request = host.querySelector<HTMLButtonElement>('[data-settings-row="requests"]')!;
      expect(request.disabled).toBe(true);
      expect(request.textContent).toContain("friend requests are unavailable");
      expect(host.querySelector('[role="note"]')?.textContent).toContain("this device is not answering anyone");
    } finally {
      dispose();
    }
  });

  it("reports selected screen changes from a row", () => {
    const props = settingsProps();
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      host.querySelector<HTMLButtonElement>('[data-settings-row="reachability"]')!.click();
      expect(props.onScreenChange).toHaveBeenCalledWith("reachability");
    } finally {
      dispose();
    }
  });

  it("reports the selected reachability choice", () => {
    const onChange = vi.fn();
    const props = settingsProps({
      screen: "reachability",
      reachability: { value: "friends", onChange },
    });
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      host.querySelector<HTMLInputElement>('input[value="everyone"]')!.click();
      expect(onChange).toHaveBeenCalledWith("everyone");
    } finally {
      dispose();
    }
  });

  it("shows locked reasons on both the row and choice screen and prevents changes", () => {
    const props = settingsProps({
      screen: "presence",
      presence: { value: "friends", onChange: vi.fn(), lockedReason: "managed by the app" },
    });
    const home = mount(() => <SettingsHub {...props} screen={null} />);
    try {
      expect(home.host.querySelector('[data-settings-row="presence"]')?.textContent).toContain("managed by the app");
      expect(home.host.querySelector('[data-settings-row="presence"]')?.textContent).toContain("locked");
    } finally {
      home.dispose();
    }
    const screen = mount(() => <SettingsHub {...props} />);
    try {
      expect(screen.host.querySelector('[role="note"]')?.textContent).toContain("managed by the app");
      expect(screen.host.querySelectorAll<HTMLInputElement>('input[type="radio"]:disabled')).toHaveLength(3);
      screen.host.querySelector<HTMLInputElement>('input[value="everyone"]')!.click();
      expect(props.presence.onChange).not.toHaveBeenCalled();
    } finally {
      screen.dispose();
    }
  });

  it("separates relay delivery from direct reach and calls only the selected relay", () => {
    const onRelayChange = vi.fn();
    const props = settingsProps({
      screen: "connections",
      connections: {
        relays: [{ id: "relay-a", label: "relay a", mayDeliverRequests: false }],
        onRelayChange,
      },
    });
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      expect(host.textContent).toContain("relay deliveries are separate from the direct reach setting");
      host.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
      expect(onRelayChange).toHaveBeenCalledWith("relay-a", true);
    } finally {
      dispose();
    }
  });

  it("reuses the security section without repeating its heading", () => {
    const props = settingsProps({
      screen: "security",
      security: {
        devices: [
          { id: "this", name: "this device", kind: "this-device", active: true, current: true },
          { id: "laptop", name: "laptop", kind: "laptop", active: true },
        ],
        onLinkDevice: vi.fn(),
        onRename: vi.fn(),
        onReplaceKey: vi.fn(),
        onRemove: vi.fn(),
        onLostOrStolen: vi.fn(),
        onAddSecurityKey: vi.fn(),
      },
    });
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      expect(host.querySelectorAll("h2, h3")).toHaveLength(1);
      expect(host.textContent).toContain("this device");
      expect(host.textContent).toContain("laptop");
    } finally {
      dispose();
    }
  });

  it("renders the existing danger confirmation when the erase screen is supplied", () => {
    const props = settingsProps({
      screen: "erase",
      danger: {
        confirmOpen: true,
        typed: "",
        confirmationWord: "erase",
        consequences: ["this device is removed"],
        onRequestDestroy: vi.fn(),
        onTypedChange: vi.fn(),
        onConfirmDestroy: vi.fn(),
        onCancel: vi.fn(),
      },
    });
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
      expect(host.textContent).toContain("erase this device is a preview");
    } finally {
      dispose();
    }
  });

  it("renders the two first-run questions without owning their values", () => {
    const props: SettingsHubProps = {
      mode: "first-run",
      firstRunQuestion: "requests",
      onContinue: vi.fn(),
      onBack: vi.fn(),
      reachability: { value: "friends", onChange: vi.fn() },
      presence: { value: "friends", onChange: vi.fn() },
      requests: { value: "allowed", onChange: vi.fn() },
    };
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      expect(host.querySelector("h2")?.textContent).toBe("friend requests");
      expect(host.textContent).toContain("question 2 of 2");
      host.querySelector<HTMLButtonElement>(".hx-settings-hub__back")!.click();
      expect(props.onBack).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });
});
