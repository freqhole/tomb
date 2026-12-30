// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { BackupStatus, PeerBackup } from "../../../../peer/backup.js";
import { SettingsHub, type SettingsHubProps } from "./settings-hub.jsx";
import { createNotificationControls } from "../../../../sounds/sounds.js";
import { cast } from "../../../../testing/peer/cast.js";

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

  it("uses the backup facade, dismisses the one-time code, and only previews a restored bundle", async () => {
    const off: BackupStatus = { state: "off", hub: null, lastOkAt: null, seq: 0, generation: 0, pending: false, reason: null };
    const on: BackupStatus = { ...off, state: "on", hub: cast.rollo.key, pending: true, generation: 1 };
    const backup = {
      status: async () => ({ ok: true, value: off } as const),
      enable: vi.fn(async () => ({ ok: true, value: { recoveryCode: "sample-only", status: on } } as const)),
      rotate: vi.fn(async () => ({ ok: true, value: { recoveryCode: "new-sample", status: on } } as const)),
      disable: vi.fn(async () => ({ ok: true, value: { ...off, state: "opted_out" } } as const)),
      restore: vi.fn(async () => ({ ok: true, value: { identityId: "nancy", generation: 1, friends: 2, createdAt: 0, datasets: {} } } as const)),
      usage: vi.fn(async () => ({ ok: true, value: { hubs: [
        { hub: cast.sluggo.key, used: 80, allowed: 200, datasets: [{ name: "devices", bytes: 80 }] },
        { hub: cast.rollo.key, used: 400, allowed: 1000, datasets: [{ name: "friends", bytes: 400 }] },
      ] } } as const)),
      exportFile: vi.fn(async () => ({ ok: false, reason: "failed", detail: "unused" } as const)),
    } satisfies PeerBackup;
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps({ screen: "backup", backup })} />);
    const click = (label: string) => {
      const button = Array.from(host.querySelectorAll("button")).find(button => button.textContent?.trim() === label);
      expect(button).toBeDefined();
      button!.click();
    };
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("backup is not set up yet"));
      expect(backup.usage).not.toHaveBeenCalled();
      click("create encrypted backup");
      await vi.waitFor(() => expect(host.querySelector("code")?.textContent).toBe("sample-only"));
      click("i saved it");
      expect(host.querySelector("code")).toBeNull();
      expect(host.textContent).toContain("changes since the last backup");
      await vi.waitFor(() => expect(host.querySelector("progress")?.value).toBe(400));
      expect(host.querySelector("progress")?.max).toBe(1000);
      click("view dataset sizes");
      expect(host.querySelector("li")?.textContent).toContain("friends");
      click("back to backup");
      click("replace recovery code");
      await vi.waitFor(() => expect(host.querySelector("code")?.textContent).toBe("new-sample"));
      click("i saved it");
      click("restore with a code");
      host.querySelector("input")!.value = "sample-only";
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(host.textContent).toContain("this backup has not been applied"));
      expect(host.textContent).toMatch(/friends:\s*\u2068?2/);
      expect(backup.restore).toHaveBeenCalledExactlyOnceWith("sample-only");
      click("close preview");
      click("turn off backup");
      await vi.waitFor(() => expect(host.textContent).toContain("backup is off"));
    } finally {
      dispose();
    }
  });

  it.each(["no allowance", "no matching hub", "failed"] as const)("does not invent a quota or usage with %s", async variant => {
    const unavailable = async () => ({ ok: false, reason: "failed", detail: "offline" } as const);
    const backup: PeerBackup = {
      status: async () => ({ ok: true, value: { state: "on", hub: cast.rollo.key, lastOkAt: null,
        seq: 1, generation: 1, pending: false, reason: null } }),
      enable: unavailable, rotate: unavailable, disable: unavailable, restore: unavailable, exportFile: unavailable,
      usage: vi.fn(async () => variant === "failed" ? unavailable() : { ok: true as const, value: { hubs: [
        { hub: variant === "no matching hub" ? cast.sluggo.key : cast.rollo.key, used: 400, bundleCap: 1000, datasets: [] },
      ] } }),
    };
    const { host, dispose } = mount(() => <SettingsHub {...settingsProps({ screen: "backup", backup })} />);
    try {
      await vi.waitFor(() => {
        expect(backup.usage).toHaveBeenCalledOnce();
        expect(host.textContent?.replace(/[\u2066-\u2069]/gu, "")).toContain(
          variant === "no allowance" ? "400 B" : "does not report backup storage usage",
        );
      });
      expect(host.querySelector("progress")).toBeNull();
      expect(host.textContent).not.toContain("no class storage limit");
      expect(host.textContent?.includes("view dataset sizes")).toBe(variant === "no allowance");
    } finally { dispose(); }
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
