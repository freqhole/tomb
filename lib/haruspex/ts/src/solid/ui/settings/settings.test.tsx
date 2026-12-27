// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ConnectionRow } from "./connection-row.jsx";
import { DangerZone } from "./danger-zone.jsx";
import { SegmentedChoice } from "./segmented-choice.jsx";
import { SettingsScreen } from "./settings-screen.jsx";
import { ToggleRow } from "./toggle-row.jsx";
import { NotificationSettings } from "./notifications/notification-settings.jsx";
import { createNotificationControls } from "../../../sounds/sounds.js";

function mount(view: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(view, host);
  return { host, dispose: () => { stop(); host.remove(); } };
}

describe("settings pieces", () => {
  it("offers the master, chat notifications and three sounds, preserving them while disabled", () => {
    const controls = createNotificationControls();
    const { host, dispose } = mount(() => <NotificationSettings controls={controls} />);
    try {
      const switches = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
      expect(switches).toHaveLength(5);
      expect(host.querySelector(`#${switches[1].getAttribute("aria-labelledby")}`)?.textContent).toBe("notify about chats");
      expect(host.textContent).toContain("friend came online");
      expect(host.textContent).toContain("new notification");
      expect(host.textContent).toContain("new chat message");
      for (const toggle of switches.slice(1)) {
        toggle.click();
        expect(toggle.getAttribute("aria-checked")).toBe("false");
      }
      switches[0].click();
      expect(switches.slice(1).every(toggle => toggle.disabled)).toBe(true);
      switches[0].click();
      expect(switches.slice(1).every(toggle => !toggle.disabled && toggle.getAttribute("aria-checked") === "false")).toBe(true);
      switches[3].click();
      expect(controls.read()).toEqual({ enabled: true, chats: false, friendOnline: false, notification: true, chatMessage: false });
      controls.update({ enabled: false });
      expect(switches[0].getAttribute("aria-checked")).toBe("false");
    } finally { dispose(); }
  });

  it("keeps an enabled chat notification choice when the master is off", () => {
    const controls = createNotificationControls();
    const { host, dispose } = mount(() => <NotificationSettings controls={controls} />);
    try {
      const switches = host.querySelectorAll<HTMLButtonElement>('[role="switch"]');
      switches[0].click();
      expect(switches[1].disabled).toBe(true);
      expect(switches[1].getAttribute("aria-checked")).toBe("true");
      switches[0].click();
      expect(switches[1].disabled).toBe(false);
      expect(controls.read().chats).toBe(true);
    } finally { dispose(); }
  });

  it("shows save failures and keeps the old notification preference", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const controls = createNotificationControls({ save: () => { throw new Error("quota"); } });
    const { host, dispose } = mount(() => <NotificationSettings controls={controls} />);
    try {
      host.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(controls.read().enabled).toBe(true);
      expect(error).toHaveBeenCalledOnce();
    } finally { dispose(); error.mockRestore(); }
  });

  it("marks the selected segment and reports a new choice", () => {
    const onChange = vi.fn();
    const { host, dispose } = mount(() => (
      <SegmentedChoice
        label="profile visibility"
        options={[{ value: "friends", label: "friends" }, { value: "everyone", label: "everyone" }]}
        value="friends"
        onChange={onChange}
      />
    ));
    try {
      const radios = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(radios.map(radio => radio.getAttribute("aria-checked"))).toEqual(["true", "false"]);
      radios[1].click();
      expect(onChange).toHaveBeenCalledWith("everyone");
    } finally {
      dispose();
    }
  });

  it("reflects the switch state and reports the flipped value", () => {
    const onChange = vi.fn();
    const { host, dispose } = mount(() => <ToggleRow label="sounds" checked={false} onChange={onChange} />);
    try {
      const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      toggle.click();
      expect(onChange).toHaveBeenCalledWith(true);
    } finally {
      dispose();
    }
  });

  it("offers stop while online", () => {
    const onStop = vi.fn();
    const onStart = vi.fn();
    const { host, dispose } = mount(() => (
      <ConnectionRow status="online" address="127.0.0.1:4000" onStart={onStart} onStop={onStop} />
    ));
    try {
      const button = host.querySelector("button")!;
      expect(button.textContent).toBe("stop");
      button.click();
      expect(onStop).toHaveBeenCalledOnce();
      expect(onStart).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("shows connection status without dead controls when the host cannot control it", () => {
    const { host, dispose } = mount(() => <ConnectionRow status="offline" />);
    try {
      expect(host.textContent).toContain("offline");
      expect(host.querySelector("button")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("keeps destroy disabled until the confirmation word is typed", () => {
    const onConfirmDestroy = vi.fn();
    const onTypedChange = vi.fn();
    const props = {
      confirmOpen: true,
      confirmationWord: "destroy",
      consequences: ["keys are deleted"],
      onRequestDestroy: vi.fn(),
      onTypedChange,
      onConfirmDestroy,
      onCancel: vi.fn(),
    };
    const wrong = mount(() => <DangerZone {...props} typed="destro" />);
    try {
      expect(wrong.host.querySelector('[role="alertdialog"]')).not.toBeNull();
      const input = wrong.host.querySelector("input")!;
      input.value = "destroy";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(onTypedChange).toHaveBeenCalledWith("destroy");
      const destroy = Array.from(wrong.host.querySelectorAll("button")).find(button => button.textContent === "destroy identity and data")!;
      expect(destroy.disabled).toBe(true);
    } finally {
      wrong.dispose();
    }
    const ready = mount(() => <DangerZone {...props} typed="destroy" />);
    try {
      const destroy = Array.from(ready.host.querySelectorAll("button")).find(button => button.textContent === "destroy identity and data")!;
      expect(destroy.disabled).toBe(false);
      destroy.click();
      expect(onConfirmDestroy).toHaveBeenCalledOnce();
    } finally {
      ready.dispose();
    }
  });

  it("drops the screen heading when the host already labels it", () => {
    const props = {
      connection: { status: "offline" as const },
      profileVisibility: "friends" as const,
      incomingRequests: "everyone" as const,
      toggles: [],
      backup: {},
      danger: { confirmOpen: false, typed: "", confirmationWord: "destroy", consequences: [] },
      onStart: vi.fn(), onStop: vi.fn(), onProfileVisibilityChange: vi.fn(), onIncomingRequestsChange: vi.fn(), onToggle: vi.fn(),
      onExport: vi.fn(), onRequestDestroy: vi.fn(), onTypedChange: vi.fn(), onConfirmDestroy: vi.fn(), onCancelDestroy: vi.fn(),
    };
    const shown = mount(() => <SettingsScreen {...props} />);
    const hidden = mount(() => <SettingsScreen {...props} hideHeading />);
    const onReachabilityChange = vi.fn();
    const onPresenceChange = vi.fn();
    const network = mount(() => <SettingsScreen
      {...props}
      reachability={{ value: "friends", relayCount: 0, onChange: onReachabilityChange }}
      presenceAudience={{ value: "friends", onChange: onPresenceChange }}
      relays={{
        holdsForFriends: false, caps: { items: 5, perPeer: 2, bytes: 1024, days: 7 }, relays: [], addValue: "",
        onHoldsForFriendsChange: vi.fn(), onAddValueChange: vi.fn(), onAdd: vi.fn(),
        onRemove: vi.fn(), onRemoveConfirm: vi.fn(), onRemoveCancel: vi.fn(),
      }}
    />);
    try {
      expect(shown.host.querySelector(".hx-settings__heading")?.textContent).toBe("settings");
      expect(hidden.host.querySelector(".hx-settings__heading")).toBeNull();
      expect(shown.host.querySelector(".hx-relay-settings")).toBeNull();
      expect(shown.host.querySelector(".hx-network-choice")).toBeNull();
      expect(Array.from(network.host.querySelectorAll("[data-section]")).map(section => section.getAttribute("data-section")))
        .toEqual(["connection", "privacy", "relays", "preferences", "backup"]);
      const privacy = network.host.querySelector('[data-section="privacy"]')!;
      expect(privacy.querySelectorAll('[role="radiogroup"]')).toHaveLength(4);
      const choices = privacy.querySelectorAll(".hx-network-choice");
      choices[0].querySelector<HTMLButtonElement>("button")!.click();
      choices[1].querySelectorAll<HTMLButtonElement>("button")[1].click();
      expect(onReachabilityChange).toHaveBeenCalledWith("open");
      expect(onPresenceChange).toHaveBeenCalledWith("everyone");
      expect(network.host.lastElementChild?.lastElementChild?.classList.contains("hx-danger-zone")).toBe(true);
    } finally {
      shown.dispose();
      hidden.dispose();
      network.dispose();
    }
  });
});
