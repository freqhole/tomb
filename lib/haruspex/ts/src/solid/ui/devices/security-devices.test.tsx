// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeyRotationPicker, LostDeviceFlow } from "./security-flows.jsx";
import { ProtectAccountChecklist, SecurityDevicesSection } from "./security-devices.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

it("offers the device management actions and clamps renamed labels", () => {
  const onRename = vi.fn();
  dispose = render(() => <SecurityDevicesSection
    devices={[{ id: "phone", name: "phone", kind: "phone", active: true }]}
    onLinkDevice={vi.fn()} onRename={onRename} onReplaceKey={vi.fn()} onRemove={vi.fn()}
    onLostOrStolen={vi.fn()} onAddSecurityKey={vi.fn()}
  />, host);
  host.querySelector("summary")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  Array.from(host.querySelectorAll("button")).find(button => button.textContent === "rename")!.click();
  const input = host.querySelector("input")!;
  expect(input.maxLength).toBe(64);
  input.value = `  ${"p".repeat(70)}  `;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(onRename).toHaveBeenCalledExactlyOnceWith("phone", "p".repeat(64));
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
  expect(Array.from(host.querySelectorAll('input[name="rotation-overlap"]')).filter(input => (input as HTMLInputElement).disabled)).toHaveLength(3);
  expect(host.textContent).toContain("you cannot recover from this");
  Array.from(host.querySelectorAll("button")).find(button => button.textContent === "link a device")!.click();
  Array.from(host.querySelectorAll("button")).find(button => button.textContent === "add a passkey or security key")!.click();
  expect(onAddDevice).toHaveBeenCalledOnce();
  expect(onAddSecurityKey).toHaveBeenCalledOnce();
});
