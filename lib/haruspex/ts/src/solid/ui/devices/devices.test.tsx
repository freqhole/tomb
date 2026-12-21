// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceApprovalView, DeviceListView } from "../../../panel/view-models/devices.js";
import { DeviceList } from "./device-list.jsx";
import { DeviceApproval } from "./device-link.jsx";
import { BackupRecovery } from "./backup-recovery.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

const button = (label: string) => Array.from(host.querySelectorAll("button")).find(element => element.textContent?.trim() === label);

it("only offers removal for another device and waits for explicit confirmation", () => {
  const [model, setModel] = createSignal<DeviceListView>({
    currentId: "laptop",
    devices: [{ id: "laptop", name: "laptop", lastSeen: null }, { id: "phone", name: "phone", lastSeen: null }],
  });
  const onRemove = vi.fn();
  dispose = render(() => <DeviceList model={model()} onLink={vi.fn()} onRemove={onRemove} />, host);
  expect(host.querySelector('[aria-label="remove \u2068laptop\u2069"]')).toBeNull();
  expect(host.querySelector('[aria-label="remove \u2068phone\u2069"]')).not.toBeNull();
  expect(button("confirm removal")).toBeUndefined();
  button("remove")!.click();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("ask", "phone");
  expect(button("confirm removal")).toBeUndefined();

  setModel(value => ({ ...value, removingId: "phone" }));
  button("confirm removal")!.click();
  expect(onRemove).toHaveBeenLastCalledWith("confirm", "phone");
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
