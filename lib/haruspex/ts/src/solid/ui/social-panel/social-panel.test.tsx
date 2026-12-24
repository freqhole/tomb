// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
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

it("switches between host-provided tabs and the regular panel", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} extraTabs={[
    { id: "groups", label: "groups", content: <p>sample groups</p> },
    { id: "chat", label: "chat", content: <p>sample conversation</p> },
  ]} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    const select = (name: string) => {
      const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find(button => button.textContent?.trim() === name);
      if (!tab) throw new Error(`missing tab: ${name}`);
      tab.click();
    };
    select("groups");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("sample groups");
    select("chat");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain("sample conversation");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).not.toContain("sample groups");
    select("friends");
    expect(host.querySelector('[role="tabpanel"]')?.textContent).not.toContain("sample conversation");
  } finally {
    dispose();
    host.remove();
  }
});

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
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  } finally {
    dispose();
    host.remove();
  }
});

it("can keep the default flyout open on outside clicks while retaining Escape", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} dismissOnClickOutside={false} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  } finally {
    dispose();
    host.remove();
  }
});

it("reports an invalid friend id instead of silently ignoring it", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ..._args) => key}><SocialPanel peer={peer} /></UiI18nProvider>
  ), host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    trigger.click();
    const add = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "friends-add-title");
      expect(button).toBeDefined();
      return button!;
    });
    add.click();
    const input = host.querySelector<HTMLInputElement>(".hx-sheet input")!;
    input.value = "not a peer id";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("panel-add-id-invalid");
    input.value = "another id";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});

it("includes pending group invitations in the trigger request count", async () => {
  const self = {
    id: `ed25519-v1:${"1234abcd".repeat(8)}`,
    name: "nancy",
    initials: "N",
    tone: "pink" as const,
    description: "",
  };
  const peer = {
    snapshot: async () => ({
      self,
      connection: "online",
      friends: { groups: [] },
      requests: { pendingCount: 2 },
      groups: { owned: [], memberOf: [], invites: [{ id: "one" }] },
    } as unknown as PeerSnapshot),
    subscribe: () => () => {},
    groups: {},
  } as unknown as Peer;
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} />, host);
  try {
    const trigger = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>(".hx-panel-toolbar__button");
      expect(button).not.toBeNull();
      return button!;
    });
    expect(trigger.getAttribute("aria-label")?.replace(/[\u2066-\u2069]/gu, ""))
      .toContain("requests and invitations (waiting: 3)");
    expect(trigger.querySelector(".hx-panel-toolbar__badge")?.getAttribute("data-glyph")).toBe("3");
  } finally {
    dispose();
    host.remove();
  }
});
