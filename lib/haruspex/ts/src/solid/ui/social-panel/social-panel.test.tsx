// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { createRemotePeer } from "../../../peer/remote.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { SocialPanel } from "./social-panel.jsx";

const snapshot = {
  key: `ed25519-v1:${"1234abcd".repeat(8)}`,
  name: "nancy",
  edges: [],
  pendingRequests: [],
  outboundRequests: [],
  online: [],
  connection: "online",
  audience: "friends",
  reachability: "friends",
  findings: [],
};

it("hides unavailable profile text by default and shows it with the story flag", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const mount = (showUnavailable: boolean) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <UiI18nProvider translate={(key, ...args) =>
        key === "panel-not-available" ? `${key} ${JSON.stringify(args)}` : key
      }>
        <SocialPanel peer={peer} showUnavailable={showUnavailable} />
      </UiI18nProvider>
    ), host);
    return { host, dispose };
  };
  const hidden = mount(false);
  try {
    const trigger = await vi.waitFor(() => {
      const button = hidden.host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });

    trigger!.click();
    await vi.waitFor(() => expect(trigger!.getAttribute("aria-expanded")).toBe("true"));
    trigger!.click();
    await vi.waitFor(() => expect(trigger!.getAttribute("aria-expanded")).toBe("false"));
    trigger!.click();
    await vi.waitFor(() => {
      const profileTab = hidden.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]');
      expect(profileTab).not.toBeNull();
    });
    const tabs = Array.from(hidden.host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    tabs.find(tab => tab.textContent?.includes("profile-view-title"))?.click();
    await vi.waitFor(() => expect(hidden.host.textContent).not.toContain("peer.setProfile"));
  } finally {
    hidden.dispose();
    hidden.host.remove();
  }
  const visible = mount(true);
  try {
    const trigger = await vi.waitFor(() => {
      const button = visible.host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    trigger!.click();
    await vi.waitFor(() => expect(visible.host.querySelector('[role="tab"]')).not.toBeNull());
    const tabs = Array.from(visible.host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    tabs.find(tab => tab.textContent?.includes("profile-view-title"))?.click();
    await vi.waitFor(() => expect(visible.host.textContent).toContain("peer.setProfile"));
  } finally {
    visible.dispose();
    visible.host.remove();
  }
});

it.each(["online", "connecting", "offline"] as const)("announces the %s connection state", async connection => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({
    ok: true,
    value: { ...snapshot, connection },
  })));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => `${key} ${JSON.stringify(args)}`}>
      <SocialPanel peer={peer} />
    </UiI18nProvider>
  ), host);

  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-label")).toContain(`panel-status-${connection}`);
    expect(trigger.querySelector(`[data-presence="${connection}"]`)).not.toBeNull();
    const controlledId = trigger.getAttribute("aria-controls");
    if (controlledId === null) throw new Error("panel trigger is missing aria-controls");

    trigger.focus();
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    expect(host.querySelector(`#${controlledId}`)).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(document.activeElement).toBe(trigger);
  } finally {
    dispose();
    host.remove();
  }
});
