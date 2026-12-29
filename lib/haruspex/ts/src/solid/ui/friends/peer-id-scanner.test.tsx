// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FriendsTab } from "../social-panel/friends-tab.jsx";
import { JoinInvite } from "../requests/join-invite.jsx";
import { AddFriendSheet, type AddFriendSheetProps } from "./add-friend-sheet.jsx";

const mocks = vi.hoisted(() => ({
  instances: [] as {
    decode: (result: { data: string }) => void;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }[],
  start: vi.fn<() => Promise<void>>(),
}));

vi.mock("qr-scanner", () => ({
  default: class {
    start = mocks.start;
    stop = vi.fn();
    destroy = vi.fn();
    constructor(_video: HTMLVideoElement, decode: (result: { data: string }) => void) {
      mocks.instances.push({ decode, start: this.start, stop: this.stop, destroy: this.destroy });
    }
  },
}));

const model: AddFriendSheetProps["model"] = {
  state: "composing", introduction: "", peerId: "", status: "", detail: "",
};
const key = `ed25519-v1:${"12".repeat(32)}`;
let host: HTMLDivElement;
let dispose: (() => void) | undefined;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  mocks.instances.length = 0;
  mocks.start.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function button(text: string) {
  const found = Array.from(host.querySelectorAll("button")).find(item => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === text);
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

it("populates a valid scanned peer id without sending a request", async () => {
  const onPeerIdChange = vi.fn();
  const onSend = vi.fn();
  dispose = render(() => <AddFriendSheet model={model} onPeerIdChange={onPeerIdChange} onSend={onSend} />, host);
  button("scan a qr code").click();
  await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  mocks.instances[0].decode({ data: key });
  expect(onPeerIdChange).toHaveBeenCalledExactlyOnceWith(key);
  expect(onSend).not.toHaveBeenCalled();
  expect(host.querySelector("video")).toBeNull();
  expect(mocks.instances[0].stop).toHaveBeenCalled();
  expect(mocks.instances[0].destroy).toHaveBeenCalled();
});

it("moves the panel scanner to the add menu and opens the prefilled friend form", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const addFriend = vi.fn(async () => true);
  dispose = render(() => <FriendsTab model={{ groups: [] }} busy={false} addFriend={addFriend}
    selectedGroupId={() => undefined} onSelectedGroupChange={() => {}} />, host);
  expect(host.querySelector("video")).toBeNull();
  // an empty list has no search row; its empty state offers scanning directly.
  expect(host.querySelector('[data-tour="friend-actions"]')).toBeNull();
  // the scan choice sits just before the primary add button at the end of the row.
  Array.from(host.querySelectorAll<HTMLButtonElement>(".hx-empty-state__action button")).at(-2)!.click();
  await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  mocks.instances[0].decode({ data: key });
  expect(host.querySelector<HTMLInputElement>('[data-tour="friend-id"]')?.value).toBe(key);
  expect(host.querySelector("video")).toBeNull();
  expect(addFriend).not.toHaveBeenCalled();
});

it("rejects invalid codes and permits retrying", async () => {
  const onPeerIdChange = vi.fn();
  dispose = render(() => <AddFriendSheet model={model} onPeerIdChange={onPeerIdChange} />, host);
  button("scan a qr code").click();
  mocks.instances[0].decode({ data: "not a peer id" });
  expect(onPeerIdChange).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("valid peer id");
  button("try again").click();
  expect(mocks.instances).toHaveLength(2);
  mocks.instances[1].decode({ data: key });
  expect(onPeerIdChange).toHaveBeenCalledExactlyOnceWith(key);
});

it("reports camera failures and allows retry", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.start.mockRejectedValueOnce(new Error("permission denied"));
  dispose = render(() => <AddFriendSheet model={model} onPeerIdChange={() => {}} />, host);
  button("scan a qr code").click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("camera permission"));
  button("try again").click();
  expect(mocks.instances).toHaveLength(2);
});

it("fills the invite form from a scanned code without inspecting or joining", async () => {
  const inspect = vi.fn(async () => null);
  dispose = render(() => <JoinInvite source={{ inspect }} onClose={() => {}} />, host);
  button("scan a qr code").click();
  await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  mocks.instances[0].decode({ data: "sample invitation" });
  expect(host.querySelector("textarea")?.value).toBe("sample invitation");
  expect(inspect).not.toHaveBeenCalled();
  expect(host.querySelector("video")).toBeNull();
});

it("rejects an oversized scanned invite before inspection", async () => {
  const inspect = vi.fn(async () => null);
  dispose = render(() => <JoinInvite source={{ inspect }} onClose={() => {}} />, host);
  button("scan a qr code").click();
  await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
  mocks.instances[0].decode({ data: "x".repeat(8193) });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("too large");
  expect(inspect).not.toHaveBeenCalled();
});

it("does not offer scanning without camera support", () => {
  vi.stubGlobal("navigator", {});
  dispose = render(() => <AddFriendSheet model={model} onPeerIdChange={() => {}} />, host);
  expect(host.textContent).not.toContain("camera scanning is not available");
  expect(Array.from(host.querySelectorAll("button")).some(item => item.getAttribute("aria-label")?.includes("scan"))).toBe(false);
});

it("stops a camera even when start finishes after closing", async () => {
  let finish!: () => void;
  mocks.start.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  dispose = render(() => <AddFriendSheet model={model} onPeerIdChange={() => {}} />, host);
  button("scan a qr code").click();
  const current = mocks.instances[0];
  button("cancel").click();
  expect(current.stop).toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(current.stop).toHaveBeenCalledTimes(2));
  expect(current.destroy).toHaveBeenCalled();
});
