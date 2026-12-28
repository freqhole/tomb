// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeyRotationPicker, LostDeviceFlow } from "./security-flows.jsx";
import { ProtectAccountChecklist, SecurityDevicesSection } from "./security-devices.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

it("opens a device row and saves its clamped label once typing pauses or on blur; a blank label clears it", () => {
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
  expect(onEdit.mock.calls).toEqual([["phone", { name: "p".repeat(64) }], ["phone", { name: "" }]]);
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
