// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceApprovalView } from "../../../panel/view-models/devices.js";
import { DeviceApproval, DeviceLink } from "./device-link.jsx";
import { BackupRecovery } from "./backup-recovery.jsx";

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

it("only presents the recovery secret in the show-once state", async () => {
  const [saved, setSaved] = createSignal(false);
  const onCopy = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
  dispose = render(() => <BackupRecovery
    model={saved() ? { status: "saved" } : { status: "show-code", code: "demo-code" }}
    onAction={action => { if (action === "saved") setSaved(true); }}
    onCopy={onCopy} onRestore={vi.fn()}
  />, host);

  button("copy recovery code")!.click();
  await vi.waitFor(() => expect(onCopy).toHaveBeenCalledExactlyOnceWith("demo-code"));
  vi.unstubAllGlobals();
  button("i saved it")!.click();
  expect(host.textContent).not.toContain("demo-code");
  expect(button("copy recovery code")).toBeUndefined();
});
