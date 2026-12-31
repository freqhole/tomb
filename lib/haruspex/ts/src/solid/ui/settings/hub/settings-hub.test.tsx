// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { BackupScope, PeerBackup } from "../../../../peer/backup.js";
import { SettingsHub, type SettingsHubProps } from "./settings-hub.jsx";
import { createNotificationControls } from "../../../../sounds/sounds.js";

type SettingsModeProps = Extract<SettingsHubProps, { mode?: "settings" }>;
const unavailable = async () => ({ ok: false, reason: "failed", detail: "offline" } as const);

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
  it("renders the five notification switches in their own screen, not inside erase", () => {
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps({
      screen: "notifications", notifications: createNotificationControls(),
    })} />);
    try {
      expect(host.querySelector("h2")?.textContent).toBe("notifications");
      expect(host.querySelectorAll('[role="switch"]')).toHaveLength(5);
      expect(host.querySelector(".hx-danger-zone")).toBeNull();
    } finally { dispose(); }
  });

  it("downloads a file, shows a first recovery code once, and sends a file of another account to erase", async () => {
    const backup = {
      status: unavailable, enable: unavailable, rotate: unavailable, disable: unavailable, restore: unavailable, usage: unavailable,
      exportFile: vi.fn(async (scope: BackupScope) => ({ ok: true, value: {
        bytes: new Uint8Array([1]), recoveryCode: "sample-only", scope,
        summary: { deviceOps: 1, friends: 0, apps: 0, groups: 0, threads: 0, messages: 0, avatar: "none" },
      } } as const)),
      recoveryCode: vi.fn(async () => ({ ok: true, value: { state: "none", key: null, addedAt: null, stale: false } } as const)),
      newRecoveryCode: unavailable,
      revokeRecoveryCode: unavailable,
      importFile: vi.fn(async () => ({ ok: false, reason: "wrong_account", detail: "this backup belongs to another account" } as const)),
      copies: unavailable, setCopy: unavailable, refreshCopies: unavailable, findCopy: unavailable,
    } satisfies PeerBackup;
    const onScreenChange = vi.fn();
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:backup"), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const danger = { confirmOpen: false, typed: "", confirmationWord: "erase", consequences: [],
      onRequestDestroy: vi.fn(), onTypedChange: vi.fn(), onConfirmDestroy: vi.fn(), onCancel: vi.fn() };
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps({ screen: "backup", backup, danger, onScreenChange })} />);
    const click = (label: string) => {
      const button = Array.from(host.querySelectorAll("button")).find(button => button.textContent?.trim() === label);
      expect(button).toBeDefined();
      button!.click();
    };
    try {
      await vi.waitFor(() => expect(backup.recoveryCode).toHaveBeenCalled());
      expect(host.textContent).not.toMatch(/relay|passkey/u);
      click("download a backup file");
      await vi.waitFor(() => expect(host.querySelector("code")?.textContent).toBe("sample-only"));
      expect(backup.exportFile).toHaveBeenCalledExactlyOnceWith("full");
      click("i saved it");
      expect(host.querySelector("code")).toBeNull();
      expect(host.textContent).toContain("your backup file is ready");
      click("import history");
      const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(file, "files", { value: [new File([new Uint8Array([1])], "x.haruspex-backup")] });
      host.querySelector<HTMLInputElement>('input[type="password"]')!.value = "sample-only";
      host.querySelector<HTMLInputElement>('input[type="password"]')!.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(backup.importFile).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
      click("erase this device…");
      expect(onScreenChange).toHaveBeenCalledWith("erase");
    } finally {
      dispose();
      vi.restoreAllMocks();
    }
  });

  it("shows a grouped list with current values, scope tags and tour ids", () => {
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps()} />);
    try {
      expect(host.querySelectorAll("[data-settings-row]")).toHaveLength(3);
      expect(host.querySelectorAll("[data-tour^='settings-']")).toHaveLength(3);
      expect(host.textContent).toContain("who can reach this device");
      expect(host.textContent).toContain("this device only");
      expect(host.textContent).toContain("all your devices");
      expect(host.textContent).toContain("allowed");
      expect(host.querySelector('[data-settings-row="connections"]')).toBeNull();
      expect(host.querySelector('[data-settings-row="security"]')).toBeNull();
      expect(host.querySelector('[data-settings-row="backup"]')).toBeNull();
      expect(host.querySelector('[data-settings-row="erase"]')).toBeNull();
      expect(host.textContent).not.toContain("preview");
      expect(host.textContent).not.toContain("not connected here yet");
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

  it("puts the security heading beside the back button, which closes an open device first", () => {
    const props = settingsProps({
      screen: "security",
      security: {
        devices: [
          { id: "this", name: "this device", kind: "this-device", active: true, current: true },
          { id: "laptop", name: "laptop", kind: "laptop", active: true },
        ],
        onLinkDevice: vi.fn(),
        onEdit: vi.fn(),
        onReplaceKey: vi.fn(),
        onRemove: vi.fn(),
        onLostOrStolen: vi.fn(),
        onAddSecurityKey: vi.fn(),
      },
    });
    const { host, dispose } = mount(() => <SettingsHub {...props} />);
    try {
      expect(Array.from(host.querySelectorAll("h2, h3"), node => node.textContent)).toEqual(["security and devices"]);
      Array.from(host.querySelectorAll("button")).find(button => /open .*laptop/u.test(button.getAttribute("aria-label") ?? ""))!.click();
      const backButton = host.querySelector<HTMLButtonElement>(".hx-settings-hub__back")!;
      expect(backButton.getAttribute("aria-label") ?? backButton.textContent).toContain("back to devices");
      backButton.click();
      expect(host.textContent).toContain("this device");
      expect(props.onScreenChange).not.toHaveBeenCalled();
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
      expect(host.textContent).not.toContain("preview");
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
