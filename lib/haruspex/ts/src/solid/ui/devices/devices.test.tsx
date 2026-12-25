// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceApprovalView, DeviceListView } from "../../../panel/view-models/devices.js";
import { DeviceList } from "./device-list.jsx";
import { DeviceApproval, DeviceLink } from "./device-link.jsx";
import { BackupRecovery } from "./backup-recovery.jsx";
import { UiI18nProvider } from "../i18n/context.jsx";
import { defaultUiTranslator } from "../../../i18n/index.js";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

const button = (label: string) => Array.from(host.querySelectorAll("button"))
  .find(element => element.textContent?.trim() === label || element.getAttribute("aria-label") === label);

it("shows link words only while comparing and accepts only one answer", () => {
  const [phase, setPhase] = createSignal<"awaiting_request" | "comparing_code">("awaiting_request");
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  dispose = render(() => <DeviceLink
    offer={{ text: "hx-link:offer", phase: phase(), words: ["one", "two", "three", "four"] }}
    onConfirm={onConfirm} onCancel={onCancel}
  />, host);
  expect(button("the words match")).toBeUndefined();
  setPhase("comparing_code");
  expect(host.textContent).toContain("one two three four");
  button("the words match")!.click();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith(true);
  expect(button("the words match")).toBeUndefined();
  button("cancel")!.click();
  expect(onCancel).toHaveBeenCalledOnce();
});

it("renders a text-only challenge without qr or expiry", () => {
  dispose = render(() => <DeviceLink model={{ status: "code", code: "link text" }} onRetry={vi.fn()} />, host);
  expect(host.querySelector("code")?.textContent).toBe("link text");
  expect(host.querySelector("img")).toBeNull();
  expect(host.textContent).not.toContain("expires");
});

it("hides the offer when its countdown expires and lets the host retry", () => {
  vi.useFakeTimers();
  try {
    const onRetry = vi.fn();
    const expiresAt = Date.now() + 2000;
    dispose = render(() => <DeviceLink model={{ status: "code", code: "river moss cedar fern" }}
      challengeOffer={{ text: "hx-link:offer", expiresAt }} onRetry={onRetry} />, host);
    expect(host.querySelector('[role="timer"]')?.textContent).toMatch(/2.*seconds/);
    vi.advanceTimersByTime(1000);
    expect(host.querySelector('[role="timer"]')?.textContent).toMatch(/1.*second/);
    vi.advanceTimersByTime(1000);
    expect(host.querySelector("code")).toBeNull();
    expect(host.querySelector('[role="timer"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("this link expired");
    button("get a new code")!.click();
    expect(onRetry).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

const open = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-row-trigger]"))
  .find(row => row.getAttribute("aria-label") === `open \u2068${name}\u2069`)!.click();

it("opens a device screen from its row; removal lives there, only for another device, after confirmation", () => {
  const [model, setModel] = createSignal<DeviceListView>({
    currentId: "laptop",
    devices: [{ id: "laptop", name: "laptop", lastSeen: null }, { id: "phone", name: "phone", lastSeen: null }],
  });
  const onRemove = vi.fn();
  dispose = render(() => <DeviceList model={model()} onLink={vi.fn()} onRemove={onRemove} />, host);
  expect(button("remove")).toBeUndefined();
  open("laptop");
  expect(host.querySelector('[aria-label="remove \u2068laptop\u2069"]')).toBeNull();
  button("back to devices")!.click();
  open("phone");
  expect(host.querySelector('[aria-label="remove \u2068phone\u2069"]')).not.toBeNull();
  expect(button("confirm removal")).toBeUndefined();
  button("remove")!.click();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("ask", "phone");
  expect(button("confirm removal")).toBeUndefined();

  setModel(value => ({ ...value, removingId: "phone" }));
  button("confirm removal")!.click();
  expect(onRemove).toHaveBeenLastCalledWith("confirm", "phone");
  setModel(value => ({ ...value, removingId: undefined, devices: value.devices.filter(device => device.id !== "phone") }));
  expect(button("back to devices")).toBeUndefined();
  expect(host.querySelector("[data-row-trigger]")?.getAttribute("aria-label")).toBe("open \u2068laptop\u2069");
});

it("explains conflicts without disabling removal", () => {
  const onRemove = vi.fn();
  dispose = render(() => <DeviceList model={{
    currentId: "laptop", devices: [{ id: "phone", name: "phone", lastSeen: null, conflict: true }],
  }} onLink={vi.fn()} onRemove={onRemove} />, host);
  expect(host.querySelector('[data-hxp="badge"]')?.textContent).toBe("device conflict");
  open("phone");
  expect(host.querySelector('[role="note"]')?.textContent).toBe("device conflict");
  expect(host.textContent).toContain("this device and another disagree about who may remove whom. it shares nothing until a device you trust resolves it.");
  button("remove")!.click();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("ask", "phone");
});

it("summarizes sightings and expands the complete list", () => {
  dispose = render(() => <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}><DeviceList model={{
    currentId: "laptop",
    devices: [
      {
        id: "laptop", name: "laptop", lastSeen: null,
        lastActive: { label: "just now", dateTime: "2026-12-22T11:59:00Z" },
        app: { name: "freqhole", version: "0.3.32" },
        seenBy: ["home", "studio", "club", "garden", "shed"].map((label, index) => ({ label, dateTime: index === 4 ? "2026-12-22T11:59:00Z" : "2026-12-22T11:58:00Z" })),
      },
      { id: "phone", name: "phone", lastSeen: { label: "yesterday", dateTime: "2026-12-21" }, lastActive: null, app: null, seenBy: [] },
      { id: "tablet", name: "tablet", lastSeen: null },
    ],
  }} onLink={vi.fn()} onRemove={vi.fn()} /></UiI18nProvider>, host);
  const list = host.textContent!.replace(/[\u2068\u2069]/g, "");
  expect(list).toContain("last seen yesterday");
  expect(list).toContain("not seen yet");
  expect(list).toContain("last active 1 minute ago");
  open("laptop");
  const text = host.textContent!.replace(/[\u2068\u2069]/g, "");
  expect(text).toContain("this device");
  expect(text).toContain("last active 1 minute ago");
  expect(host.querySelector("time")?.dateTime).toBe("2026-12-22T11:59:00Z");
  expect(text).toContain("app freqhole 0.3.32");
  const details = host.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("seen by 5 relays, most recently 1 minute ago");
  expect(details.querySelectorAll("p")).toHaveLength(5);
  details.open = true;
  expect(details.textContent).toContain("garden");
});

it("shows activity without an app or sightings and keeps the link action", () => {
  const onLink = vi.fn();
  dispose = render(() => <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}><DeviceList model={{
    currentId: "laptop", devices: [{
      id: "phone", name: "phone", lastSeen: null, app: null, seenBy: [],
      lastActive: { label: "today", dateTime: "2026-12-22" },
    }],
  }} onLink={onLink} onRemove={vi.fn()} /></UiI18nProvider>, host);
  expect(host.textContent).toContain("last active");
  expect(host.textContent).not.toContain("not seen yet");
  expect(host.textContent).not.toContain("app ");
  expect(host.textContent).not.toContain("seen by");
  expect(host.querySelector("details")).toBeNull();
  button("link a device")!.click();
  expect(onLink).toHaveBeenCalledOnce();
});

it("keeps removed keys collapsed and alerts only for a removed key seen again", () => {
  const sighting = { label: "home relay", dateTime: "2026-12-22T11:55:00Z" };
  const [afterRemoval, setAfterRemoval] = createSignal(true);
  dispose = render(() => <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}><DeviceList model={{
    currentId: "laptop",
    devices: [{ id: "phone", name: "phone", lastSeen: null, afterRemoval: true, seenBy: [sighting] }],
    removedDevices: [{ id: "tablet", name: "tablet", lastSeen: null, afterRemoval: afterRemoval(), seenBy: [sighting] }],
  }} onLink={vi.fn()} onRemove={vi.fn()} /></UiI18nProvider>, host);
  const details = host.querySelector(".hx-device-removed") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("removed devices");
  expect(details.querySelector("button")).toBeNull();
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
  details.open = true;
  expect(host.querySelector('[role="alert"]')?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe(
    "this removed device was seen again 5 minutes ago by home relay. it may be in someone else's hands. if you did not expect this, change your passwords and review what this device could access.",
  );
  setAfterRemoval(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("does not offer approval after expiry or a bypass during the security-key step", () => {
  const [status, setStatus] = createSignal<DeviceApprovalView["status"]>("pending");
  const onAction = vi.fn();
  dispose = render(() => <DeviceApproval model={{ device: "phone", code: "123456", status: status(), expires: "soon" }} onAction={onAction} />, host);

  button("approve link")!.click();
  expect(onAction).toHaveBeenCalledExactlyOnceWith("approve");
  setStatus("security-key");
  expect(button("approve link")).toBeUndefined();
  button("use your security key")!.click();
  expect(onAction).toHaveBeenLastCalledWith("security-key");

  setStatus("expired");
  expect(host.querySelector("code")).toBeNull();
  expect(button("use your security key")).toBeUndefined();
  expect(button("deny link")).toBeUndefined();
});

it("only presents the recovery secret in the show-once state", () => {
  const [saved, setSaved] = createSignal(false);
  const onCopy = vi.fn();
  dispose = render(() => <BackupRecovery
    model={saved() ? { status: "saved" } : { status: "show-code", code: "demo-code" }}
    onAction={action => { if (action === "saved") setSaved(true); }}
    onCopy={onCopy} onRestore={vi.fn()}
  />, host);

  button("copy recovery code")!.click();
  expect(onCopy).toHaveBeenCalledExactlyOnceWith("demo-code");
  button("i saved it")!.click();
  expect(host.textContent).not.toContain("demo-code");
  expect(button("copy recovery code")).toBeUndefined();
});
