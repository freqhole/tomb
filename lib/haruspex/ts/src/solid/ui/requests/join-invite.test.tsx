// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { FriendsTab } from "../social-panel/friends-tab.jsx";
import { JoinInvite, type JoinInviteSource } from "./join-invite.jsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function button(text: string) {
  const found = Array.from(document.querySelectorAll("button")).find(item => item.textContent?.replace(/[\u2068\u2069]/g, "").trim() === text);
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

it("opens the invite entry from an empty people list and reports an unavailable source", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <FriendsTab model={{ groups: [] }} busy={false} addFriend={async () => true}
    selectedGroupId={() => undefined} onSelectedGroupChange={() => {}} />, host);
  button("join with an invite").click();
  expect(host.textContent).toContain("joining with an invite is not available");
  expect(button("review invite").disabled).toBe(true);
});

it("keeps an opened invite without reporting an inspection error when the source is unavailable", () => {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text="#share/example" onClose={() => {}} />, host);
  expect(host.querySelector("textarea")?.value).toBe("#share/example");
  expect(host.textContent).toContain("joining with an invite is not available");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("offers the invite entry in the add menu when people are listed", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const person = { id: "friend", name: "sluggo", initials: "S", tone: "pink" as const, description: "" };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <FriendsTab model={{ groups: [{ id: "all", heading: "all", friends: [
    { person, presence: "online" },
  ] }] }} busy={false} addFriend={async () => true}
    selectedGroupId={() => undefined} onSelectedGroupChange={() => {}} />, host);
  const trigger = host.querySelector<HTMLButtonElement>('[data-tour="friend-actions"]')!;
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  const item = await vi.waitFor(() => {
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find(entry => entry.textContent?.trim() === "join with an invite");
    expect(found).toBeDefined();
    return found!;
  });
  item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(host.textContent).toContain("joining with an invite is not available"));
});

it("reviews before joining, sends only the text, and invalidates a preview on edit", async () => {
  const join = vi.fn(async () => true);
  const inspect = vi.fn<JoinInviteSource["inspect"]>(async () => ({ resource: "wall", role: "viewer", join }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={{ inspect }} onClose={() => {}} />, host);
  const text = host.querySelector("textarea")!;
  expect(host.querySelectorAll("input")).toHaveLength(0);
  input(text, "sample words");
  button("review invite").click();
  await vi.waitFor(() => expect(host.textContent).toMatch(/as\W*viewer/));
  expect(inspect).toHaveBeenCalledWith("sample words");
  expect(join).not.toHaveBeenCalled();
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  input(text, "other words");
  expect(host.textContent).not.toMatch(/as\W*viewer/);
  button("review invite").click();
  await vi.waitFor(() => expect(host.textContent).toMatch(/as\W*viewer/));
  button("join wall").click();
  await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("you joined wall as viewer"));
  expect(join).toHaveBeenCalledWith({ befriend: false });
});

it("offers befriending the inviter, unchecked, and forwards the choice", async () => {
  const join = vi.fn(async () => true);
  const inviter = { id: "nancy", name: "nancy", initials: "N", tone: "pink" as const, description: "" };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={{ inspect: async () => ({ inviter, resource: "freqhole", role: "member", join }) }}
    onClose={() => {}} />, host);
  input(host.querySelector("textarea")!, "sample");
  button("review invite").click();
  const befriend = await vi.waitFor(() => {
    const found = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(found).not.toBeNull();
    return found!;
  });
  expect(befriend.checked).toBe(false);
  befriend.click();
  button("join freqhole").click();
  await vi.waitFor(() => expect(join).toHaveBeenCalledWith({ befriend: true }));
});

it("does not display a late preview after the input changes", async () => {
  let resolve!: (value: Awaited<ReturnType<JoinInviteSource["inspect"]>>) => void;
  const source: JoinInviteSource = { inspect: () => new Promise(next => { resolve = next; }) };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={source} onClose={() => {}} />, host);
  input(host.querySelector("textarea")!, "first");
  button("review invite").click();
  input(host.querySelector("textarea")!, "second");
  resolve({ resource: "old", role: "viewer", join: async () => true });
  await Promise.resolve();
  expect(host.textContent).not.toContain("old");
});

it("reports a refused invite without claiming success", async () => {
  const source: JoinInviteSource = { inspect: async () => ({ resource: "wall", role: "viewer", join: async () => false }) };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={source} onClose={() => {}} />, host);
  input(host.querySelector("textarea")!, "sample");
  button("review invite").click();
  await vi.waitFor(() => expect(host.textContent).toMatch(/as\W*viewer/));
  button("join wall").click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
  expect(host.textContent).not.toContain("you joined");
});

it("shows a closed invite without a way to join it", async () => {
  const join = vi.fn(async () => true);
  const source: JoinInviteSource = { inspect: async () => ({ resource: "wall", role: "viewer", status: "revoked", join }) };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={source} onClose={() => {}} />, host);
  input(host.querySelector("textarea")!, "sample");
  button("review invite").click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("cancelled this invite"));
  expect(() => button("join wall")).toThrow();
});
