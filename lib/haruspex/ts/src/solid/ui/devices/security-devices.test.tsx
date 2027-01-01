// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeyRotationPicker, LostDeviceFlow } from "./security-flows.jsx";
import { ProtectAccountChecklist, SecurityDevicesSection, type SecurityDeviceItem } from "./security-devices.jsx";
import { UiI18nProvider } from "../i18n/context.jsx";
import { defaultUiTranslator } from "../../../i18n/index.js";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

const button = (label: string) => Array.from(host.querySelectorAll("button")).find(element => element.textContent?.trim() === label || element.getAttribute("aria-label") === label);
const open = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-row-trigger]"))
  .find(row => row.getAttribute("aria-label") === `open \u2068${name}\u2069`)!.click();
const text = () => host.textContent!.replace(/[\u2068\u2069]/g, "");
const at = (ui: () => import("solid-js").JSX.Element) => render(() => <UiI18nProvider translate={defaultUiTranslator} locale="en-US"
  timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}>{ui()}</UiI18nProvider>, host);

it("removes only another device, after explaining and confirming, and closes its screen once gone", () => {
  const [devices, setDevices] = createSignal<SecurityDeviceItem[]>([{ id: "laptop", name: "laptop", current: true }, { id: "phone", name: "phone" }]);
  const onRemove = vi.fn((id: string) => setDevices(list => list.filter(device => device.id !== id)));
  dispose = render(() => <SecurityDevicesSection devices={devices()} onLinkDevice={vi.fn()} onRemove={onRemove} />, host);
  expect(host.querySelector("input")).toBeNull();
  open("laptop");
  expect(button("remove")).toBeUndefined();
  button("back to devices")!.click();
  open("phone");
  button("remove")!.click();
  button("continue")!.click();
  const confirm = button("confirm removal")!;
  expect(confirm.disabled).toBe(true);
  host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  confirm.click();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("phone");
  expect(button("back to devices")).toBeUndefined();
  expect(host.querySelector("[data-row-trigger]")?.getAttribute("aria-label")).toBe("open \u2068laptop\u2069");
});

it("explains conflicts without disabling removal", () => {
  dispose = render(() => <SecurityDevicesSection devices={[{ id: "phone", name: "phone", conflict: true }]} onLinkDevice={vi.fn()} onRemove={vi.fn()} />, host);
  expect(host.querySelector('[data-hxp="badge"]')?.textContent).toBe("device conflict");
  open("phone");
  expect(host.querySelector('[role="note"]')?.textContent).toContain("this device and another disagree about who may remove whom.");
  expect(button("remove")).toBeDefined();
});

it("summarizes activity, apps and sightings, and keeps the link action", () => {
  const onLinkDevice = vi.fn();
  dispose = at(() => <SecurityDevicesSection onLinkDevice={onLinkDevice} onRemove={vi.fn()} devices={[
    {
      id: "laptop", name: "laptop", current: true,
      lastActive: { label: "just now", dateTime: "2026-12-22T11:59:00Z" },
      app: { name: "freqhole", version: "0.3.32" },
      appLabel: { name: "haruspex", host: "example.com:5173" },
      seenBy: ["home", "studio", "club", "garden", "shed"].map((label, index) => ({ label, dateTime: index === 4 ? "2026-12-22T11:59:00Z" : "2026-12-22T11:58:00Z" })),
    },
    { id: "phone", name: "phone", lastSeen: { label: "yesterday", dateTime: "2026-12-21" }, appLabel: { name: "net.freqhole.necropolis" } },
    { id: "tablet", name: "tablet" },
  ]} />);
  expect(text()).toContain("haruspex on example.com:5173");
  expect(text()).toContain("net.freqhole.necropolis");
  expect(text()).toContain("last seen yesterday");
  expect(text()).toContain("not seen yet");
  expect(text()).toContain("last active 1 minute ago");
  button("link a device")!.click();
  expect(onLinkDevice).toHaveBeenCalledOnce();
  open("laptop");
  expect(text()).toContain("this device");
  expect(host.querySelector("time")?.dateTime).toBe("2026-12-22T11:59:00Z");
  expect(text()).toContain("app freqhole 0.3.32");
  expect(text()).toContain("haruspex on example.com:5173");
  const details = host.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("seen by 5 relays, most recently 1 minute ago");
  expect(details.querySelectorAll("p")).toHaveLength(5);
  button("back to devices")!.click();
  open("phone");
  expect(text()).not.toContain("app ");
  expect(host.querySelector("details")).toBeNull();
});

it("keeps removed keys collapsed and alerts only for a removed key seen again", () => {
  const sighting = { label: "home relay", dateTime: "2026-12-22T11:55:00Z" };
  const [afterRemoval, setAfterRemoval] = createSignal(true);
  dispose = at(() => <SecurityDevicesSection onLinkDevice={vi.fn()} onRemove={vi.fn()}
    devices={[{ id: "phone", name: "phone", afterRemoval: true, seenBy: [sighting] }]}
    removed={[{ id: "tablet", name: "tablet", afterRemoval: afterRemoval(), seenBy: [sighting] }]} />);
  const details = host.querySelector(".hx-device-removed") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("removed devices");
  expect(details.querySelector("button")).toBeNull();
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(host.querySelector('[role="alert"]')?.textContent?.replace(/[\u2068\u2069]/g, "")).toMatch(/^this removed device was seen again 5 minutes ago by home relay\./);
  setAfterRemoval(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("opens a device row and saves its clamped label; a blank edit keeps the saved name", () => {
  const onEdit = vi.fn();
  dispose = render(() => <SecurityDevicesSection
    devices={[{ id: "phone", name: "phone", kind: "phone", active: true }]}
    onLinkDevice={vi.fn()} onEdit={onEdit} onReplaceKey={vi.fn()} onRemove={vi.fn()}
    onLostOrStolen={vi.fn()} onAddSecurityKey={vi.fn()}
  />, host);
  Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label")?.startsWith("open "))!.click();
  const input = host.querySelector("input")!;
  expect(input.maxLength).toBe(64);
  const type = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  vi.useFakeTimers();
  type("p");
  type(`  ${"p".repeat(70)}  `);
  vi.advanceTimersByTime(400);
  type("   ");
  input.dispatchEvent(new Event("blur"));
  vi.useRealTimers();
  expect(onEdit.mock.calls).toEqual([["phone", { name: "p".repeat(64) }]]);
  expect(input.value).toBe("phone");
  expect(Array.from(host.querySelectorAll("button"), button => button.textContent)).toEqual(expect.arrayContaining(["remove", "lost or stolen", "replace key"]));
});

it("hides account protection when both safeguards exist", () => {
  dispose = render(() => <ProtectAccountChecklist
    hasSecondDevice hasSecurityKey onLinkDevice={vi.fn()} onAddSecurityKey={vi.fn()}
  />, host);
  expect(host.querySelector(".hx-protect-account")).toBeNull();
});

it("caps overlap choices and shows the no-recovery path without another device or key", () => {
  const onAddDevice = vi.fn();
  const onAddSecurityKey = vi.fn();
  dispose = render(() => <>
    <KeyRotationPicker value="one-day" maxOverlap="one-day" onChange={vi.fn()} onStart={vi.fn()} />
    <LostDeviceFlow devices={[{ id: "phone", name: "phone" }]} selectedId="phone" step="select"
      hasOtherDevice={false} hasSecurityKey={false} onSelect={vi.fn()} onContinue={vi.fn()}
      onConfirm={vi.fn()} onReplaceKeys={vi.fn()} onAddDevice={onAddDevice} onAddSecurityKey={onAddSecurityKey} />
  </>, host);
  expect(Array.from(host.querySelectorAll('input[type="radio"]')).filter(input => (input as HTMLInputElement).disabled)).toHaveLength(3);
  expect(host.textContent).toContain("you cannot recover from this");
  Array.from(host.querySelectorAll("button")).find(button => button.textContent === "link a device")!.click();
  Array.from(host.querySelectorAll("button")).find(button => button.textContent === "add a passkey or security key")!.click();
  expect(onAddDevice).toHaveBeenCalledOnce();
  expect(onAddSecurityKey).toHaveBeenCalledOnce();
});
