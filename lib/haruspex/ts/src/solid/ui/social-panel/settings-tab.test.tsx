// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { castAddressSigner } from "../../../testing/peer/cast.js";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { createRemotePeer } from "../../../peer/remote.js";
import { SettingsTab } from "./settings-tab.jsx";
import { stubListLayout } from "../list/test-layout.js";
import { SocialPanel } from "./social-panel.jsx";
import { defaultUiTranslator as t } from "../../../i18n/index.js";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

const button = (host: HTMLElement, text: string) => {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
    .find(element => element.textContent?.trim() === text);
  expect(found, text).toBeDefined();
  return found!;
};

it("keeps profile settings usable when a story peer has no apps port", async () => {
  const { peers: { nancy } } = buildWorld(["nancy"]);
  const view = await nancy.snapshot();
  const peer = { ...nancy };
  Reflect.deleteProperty(peer, "apps");
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SettingsTab view={view} panel={{ peer }}
    run={async command => (await command()).ok} profile={() => <p data-profile>profile content</p>}
    update={() => {}} />, host);
  try {
    expect(host.querySelector('[data-settings-row="apps"]')).toBeNull();
    host.querySelector<HTMLButtonElement>('[data-tour="settings-profile"]')!.click();
    expect(host.querySelector("[data-profile]")?.textContent).toBe("profile content");
  } finally {
    dispose();
    host.remove();
    await nancy.close();
  }
});

it.each(["eraseDevice", "destroyIdentity", "wipeLocal"] as const)("routes %s to the device facade", async action => {
  const world = await buildDeviceWorld({
    name: "settings wipe", cast: ["nancy", "nancy.phone"],
    peers: { "nancy.phone": { identity: "nancy", device: "phone" } }, steps: [],
  });
  const peer = world.peers.nancy;
  const snapshot = await peer.snapshot();
  const view = { ...snapshot, devices: { ...snapshot.devices, retired: action === "wipeLocal" } };
  const command = vi.spyOn(peer.devices, action).mockResolvedValue({
    ok: true, value: { notified: [], backup: [], wiped: true },
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SettingsTab view={view} panel={{ peer }}
    run={async work => (await work()).ok} profile={() => null} update={() => {}} />, host);
  try {
    host.querySelector<HTMLButtonElement>('[data-settings-row="erase"]')!.click();
    if (action === "wipeLocal") {
      expect(host.querySelector('[role="alertdialog"]')).toBeNull();
      button(host, "erase this device's data").click();
    } else {
      const destroy = action === "destroyIdentity";
      button(host, destroy ? "destroy identity…" : "erase this device…").click();
      const confirm = button(host, destroy ? "destroy identity and data" : "erase this device's data");
      expect(confirm.disabled).toBe(true);
      const input = host.querySelector<HTMLInputElement>('[role="alertdialog"] input')!;
      input.value = destroy ? "destroy" : "erase";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(confirm.disabled).toBe(false);
      confirm.click();
    }
    expect(command).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toContain("was erased"));
  } finally {
    dispose();
    host.remove();
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  }
});

it("offers to erase this device's data after a refusal barred its restore", async () => {
  const world = await buildDeviceWorld({ name: "settings refused", cast: ["nancy"], peers: {}, steps: [] });
  const nancy = world.peers.nancy;
  const snapshot = await nancy.snapshot();
  const view = { ...snapshot, devices: { ...snapshot.devices, recovery: "no_longer_works" as const } };
  const command = vi.spyOn(nancy.devices, "wipeLocal").mockResolvedValue({
    ok: true, value: { notified: [], backup: [], wiped: true },
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SettingsTab view={view} panel={{ peer: nancy }}
    run={async work => (await work()).ok} profile={() => null} update={() => {}} />, host);
  try {
    host.querySelector<HTMLButtonElement>('[data-settings-row="erase"]')!.click();
    button(host, "erase this device's data").click();
    expect(command).toHaveBeenCalledOnce();
  } finally {
    dispose();
    host.remove();
    await nancy.close();
  }
});

it("lists devices, confirms removal, and accepts a link offer", async () => {
  const world = await buildDeviceWorld({
    name: "settings devices", cast: ["nancy", "nancy.phone", "nancy.tablet"],
    peers: {
      "nancy.phone": { identity: "nancy", device: "phone" },
      "nancy.tablet": { identity: "nancy", device: "tablet", linked: false },
    },
    steps: [],
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={world.peers.nancy} open route={{ tab: "settings" }} />, host);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-settings-row="devices"]');
      expect(found).not.toBeNull();
      return found!;
    });
    row.click();
    const phone = castAddressSigner("nancy.phone").key;
    await vi.waitFor(() => expect(host.textContent).toContain(phone));
    Array.from(host.querySelectorAll<HTMLButtonElement>("[data-row-trigger]"))
      .find(element => element.closest("li")?.textContent?.includes(phone))!.click();
    const name = host.querySelector<HTMLInputElement>(".hx-security-device__name input")!;
    name.value = "studio";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    name.dispatchEvent(new Event("blur"));
    await vi.waitFor(async () => expect((await world.peers.nancy.snapshot()).devices.entries.find(entry => entry.key === phone)?.label).toBe("studio"));
    await vi.waitFor(() => expect(host.textContent).toContain("studio"));
    host.querySelector<HTMLButtonElement>('[aria-label^="device icon:"]')!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    const icon = await vi.waitFor(() => {
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find(element => element.textContent?.includes("tablet"));
      expect(item).toBeDefined();
      return item!;
    });
    icon.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(async () => expect((await world.peers["nancy.phone"].snapshot()).devices.entries.find(
      entry => entry.key === phone)).toMatchObject({ label: "studio", icon: "tablet" }));
    button(host, "remove").click();
    button(host, "continue").click();
    host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    button(host, "confirm removal").click();
    await vi.waitFor(async () => expect((await world.peers.nancy.snapshot()).devices.entries.find(entry => entry.key === phone)?.status).toBe("removed"));
    await vi.waitFor(() => expect(button(host, "link a device")).not.toBeNull());
    button(host, "link a device").click();
    const input = host.querySelector<HTMLInputElement>("form input")!;
    input.value = "invalid offer";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not apply the change"));
    expect(host.querySelector("form")).not.toBeNull();
    const opened = await world.peers["nancy.tablet"].devices.openLinkOffer();
    if (!opened.ok) throw new Error(opened.reason);
    input.value = opened.value.text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(host.textContent).toContain("the words match"));
    expect(host.textContent).toContain(opened.value.link.words()!.join(" "));
    opened.value.link.confirm(true);
    button(host, "the words match").click();
    await vi.waitFor(async () => expect((await world.peers.nancy.snapshot()).devices.entries
      .find(entry => entry.key === castAddressSigner("nancy.tablet").key)?.status).toBe("active"));
    await vi.waitFor(() => expect(host.textContent).toContain("device linked"));
  } finally {
    dispose();
    host.remove();
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  }
});

it("shows consent requests and revokes actual connected app grants", async () => {
  const layout = stubListLayout({ viewportHeight: 300, rowHeight: () => 48 });
  const { peers: { nancy } } = buildWorld(["nancy"]);
  const host = document.body.appendChild(document.createElement("div"));
  try {
    expect(await nancy.apps.register({ id: "studio", name: "record studio" })).toEqual({ ok: true });
    expect((await nancy.apps.request("studio", { read: [{ kind: "dataset", name: "profile" }], write: [] }, "show profile")).ok).toBe(true);
    const dispose = render(() => <SocialPanel peer={nancy} open route={{ tab: "settings" }} />, host);
    try {
      const row = await vi.waitFor(() => {
        const found = host.querySelector<HTMLButtonElement>('[data-settings-row="apps"]');
        expect(found).not.toBeNull();
        return found!;
      });
      row.click();
      await vi.waitFor(() => expect(host.textContent).toContain("show profile"));
      button(host, "grant access").click();
      await vi.waitFor(() => expect(host.textContent).toContain("record studio"));
      expect(host.textContent).toMatch(/expires\s*\u2068?never/);
      const app = await vi.waitFor(() => {
        const found = host.querySelector<HTMLButtonElement>("[data-row-trigger]");
        expect(found).not.toBeNull();
        return found!;
      });
      app.click();
      await vi.waitFor(() => expect(host.textContent).toContain("show this app's profile status"));
      const activity = host.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(activity?.getAttribute("aria-checked")).toBe("false");
      activity?.click();
      await vi.waitFor(async () => expect(await nancy.apps.getActivity("studio")).toEqual({ ok: true, value: true }));
      await vi.waitFor(() => expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true"));
      vi.spyOn(nancy.apps, "revoke").mockResolvedValueOnce({ ok: false, reason: "failed", detail: "store failed" });
      button(host, "revoke").click();
      await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not apply the change"));
      expect((await nancy.snapshot()).access?.appGrants).toHaveLength(1);
      host.querySelector<HTMLButtonElement>("[data-row-trigger]")!.click();
      button(host, "revoke").click();
      await vi.waitFor(async () => expect((await nancy.snapshot()).access?.appGrants).toHaveLength(0));
      await vi.waitFor(() => expect(host.textContent).toContain("no connected apps"));
    } finally {
      dispose();
    }
  } finally {
    host.remove();
    layout.restore();
    await nancy.close();
  }
});

it("reports an app registry failure instead of showing an empty list", async () => {
  const { peers: { nancy } } = buildWorld(["nancy"]);
  vi.spyOn(nancy.apps, "list").mockResolvedValue({ ok: false, reason: "failed", detail: "store failed" });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={nancy} open route={{ tab: "settings" }} />, host);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-settings-row="apps"]');
      expect(found).not.toBeNull();
      return found!;
    });
    row.click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not load peer state"));
    expect(host.textContent).not.toContain("no connected apps");
  } finally {
    dispose();
    host.remove();
    await nancy.close();
  }
});

it("uses remote consent when access is reported and hides missing device data", async () => {
  const call = vi.fn(({ method }: { method: string }) => {
    if (method === "snapshot") return { ok: true as const, value: {
      key: castAddressSigner("nancy").key, name: "nancy", edges: [], pendingRequests: [], outboundRequests: [],
      online: [], audience: "friends", reachability: "friends", findings: [],
      access: { knocksIn: [], knocksOut: [], appGrants: [], consent: [{
        id: "request", app: "studio", reason: "show profile", read: ["profile"], write: [], expires: "", status: "pending", relay: false,
      }] },
    } };
    if (method === "listApps") return { ok: true as const, value: { ok: true, value: [{ id: "studio", name: "record studio" }] } };
    if (method === "consent_grant") return { ok: true as const, value: { ok: true } };
    throw new Error(`unexpected method ${method}`);
  });
  const peer = createRemotePeer(createLoopbackChannel(call));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open route={{ tab: "settings" }} />, host);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-settings-row="apps"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(host.querySelector('[data-settings-row="devices"]')).toBeNull();
    expect(host.querySelector('[data-settings-row="security"]')).toBeNull();
    row.click();
    await vi.waitFor(() => expect(host.textContent).toContain("show profile"));
    button(host, "grant access").click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith(expect.objectContaining({
      method: "consent_grant", params: { id: "request", access: "full" },
    })));
  } finally {
    dispose();
    host.remove();
  }
});

it("opens a read-only stored data report only for a peer that has storage", async () => {
  const call = vi.fn(({ method }: { method: string }) => {
    if (method === "snapshot") return { ok: true as const, value: {
      key: castAddressSigner("nancy").key, name: "nancy", edges: [], pendingRequests: [], outboundRequests: [],
      online: [], audience: "friends", reachability: "friends", findings: [],
    } };
    if (method === "storage_report") return { ok: true as const, value: {
      totalBytes: 2048, kinds: [{ kind: "profile", bytes: 1024 }, { kind: "chat", bytes: 1024 }],
    } };
    throw new Error(`unexpected method ${method}`);
  });
  const peer = createRemotePeer(createLoopbackChannel(call));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <SocialPanel peer={peer} open route={{ tab: "settings" }} />, host);
  const { peers: { nancy } } = buildWorld(["nancy"]);
  const local = document.body.appendChild(document.createElement("div"));
  const disposeLocal = render(() => <SocialPanel peer={nancy} open route={{ tab: "settings" }} />, local);
  try {
    const row = await vi.waitFor(() => {
      const found = host.querySelector<HTMLButtonElement>('[data-settings-row="storage"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "storage_report" }));
    row.click();
    await vi.waitFor(() => expect(host.textContent).toContain("haruspex data stored on this device"));
    expect(host.textContent).toContain(t("storage-size-kib", { value: 2 }));
    expect(host.textContent).toContain("not the disk space");
    expect(host.querySelectorAll('.hx-storage button')).toHaveLength(0);
    await vi.waitFor(() => expect(local.querySelector('[data-settings-row="profile"]')).not.toBeNull());
    expect(local.querySelector('[data-settings-row="storage"]')).toBeNull();
  } finally {
    dispose();
    disposeLocal();
    host.remove();
    local.remove();
    await nancy.close();
  }
});
