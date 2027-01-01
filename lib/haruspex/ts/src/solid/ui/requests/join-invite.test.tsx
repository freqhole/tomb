// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { setLogSink } from "../../../log.js";
import type { Peer } from "../../../peer/api.js";
import type { InviteResult } from "../../../peer/invites.js";
import { shareFragment } from "../../../share/codec.js";
import { FriendsTab } from "../social-panel/friends-tab.jsx";
import { JoinInvite, type JoinInviteSource } from "./join-invite.jsx";
import { createJoinInviteSource } from "./join-invite-source.js";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  setLogSink(undefined);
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
  const inspect = vi.fn<JoinInviteSource["inspect"]>(async () => ({ resource: "wall", join }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={{ inspect }} onClose={() => {}} />, host);
  const text = host.querySelector("textarea")!;
  expect(host.querySelectorAll("input")).toHaveLength(0);
  input(text, "sample words");
  button("review invite").click();
  await vi.waitFor(() => expect(host.textContent).toContain("not yet checked"));
  expect(inspect).toHaveBeenCalledWith("sample words");
  expect(join).not.toHaveBeenCalled();
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  input(text, "other words");
  expect(host.textContent).not.toContain("not yet checked");
  button("review invite").click();
  await vi.waitFor(() => expect(host.textContent).toContain("not yet checked"));
  button("join wall").click();
  await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("you joined wall."));
  expect(join).toHaveBeenCalledWith({ befriend: false });
});

it("does not display a late preview after the input changes", async () => {
  let resolve!: (value: Awaited<ReturnType<JoinInviteSource["inspect"]>>) => void;
  const source: JoinInviteSource = { inspect: () => new Promise(next => { resolve = next; }) };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite source={source} onClose={() => {}} />, host);
  input(host.querySelector("textarea")!, "first");
  button("review invite").click();
  input(host.querySelector("textarea")!, "second");
  resolve({ resource: "old", join: async () => true });
  await Promise.resolve();
  expect(host.textContent).not.toContain("old");
});

it("shows unchecked link details, then only the actual grant without offering friendship", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const onClose = vi.fn();
  const inspect = vi.fn(async () => ({ status: "unavailable" }));
  const redeem = vi.fn(async () => ({ status: "joined", role: "member" }));
  const addFriend = vi.fn();
  const peer = { invites: { inspect, redeem }, addFriend } as unknown as Peer;
  const text = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", code: "invite_secret_12345",
    title: "wall", inviter: { name: "nancy", key: "b".repeat(64) } });
  dispose = render(() => <JoinInvite text={text} onClose={onClose} source={createJoinInviteSource(peer, { resourceId: "wall" })} />, host);
  await vi.waitFor(() => expect(button("join wall").disabled).toBe(false));
  expect(host.textContent).toContain("not yet checked");
  expect(host.textContent).toContain("nancy");
  expect(host.textContent).not.toContain("member");
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
  expect(redeem).not.toHaveBeenCalled();
  button("join wall").click();
  await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("you joined wall as member"));
  expect(redeem).toHaveBeenCalledOnce();
  expect(addFriend).not.toHaveBeenCalled();
  button("done").click();
  expect(onClose).toHaveBeenCalledWith("joined", text);
});

it("preserves join success while showing a cleanup failure", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text="sample" onClose={() => {}} source={{
    inspect: async () => ({ resource: "wall", join: async () => ({
      status: "joined", role: "member", storageCleanupFailed: true,
    }) }),
  }} />, host);
  (await vi.waitFor(() => button("join wall"))).click();
  await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("you joined wall as member"));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("saved invite could not be checked or removed");
});

it.each([
  [{ status: "unavailable" }, "could not review or use this invite"],
  [{ status: "expired" }, "this invite has expired. ask for a new one."],
  [{ status: "used_up" }, "this invite has already been used. ask for a new one."],
  [{ status: "revoked" }, "this invite was cancelled. ask for a new one."],
] satisfies [InviteResult, string][])("shows generic copy for %o only after redemption", async (result, message) => {
  const peer = { invites: { redeem: async () => result } } as unknown as Peer;
  const text = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", code: "invite_secret_12345" });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text={text} onClose={() => {}}
    source={createJoinInviteSource(peer, { resourceId: "wall", resourceName: "the wall" })} />, host);
  const join = await vi.waitFor(() => button("join the wall"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector(".hx-join-invite__preview i")).toBeNull();
  join.click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain(message));
  expect(host.querySelector('[role="alert"]')?.textContent).not.toContain("  ");
  expect(host.textContent).not.toContain("invite_secret_12345");
  if (result.status !== "unavailable") expect(() => button("join the wall")).toThrow();
});

it("does not log a bearer code even if a redeem error contains it", async () => {
  const logs: string[] = [];
  setLogSink((_level, line) => logs.push(line));
  const code = "invite_secret_12345";
  const peer = { invites: {
    redeem: async () => { throw new Error(code); },
  } } as unknown as Peer;
  const text = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", code });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text={text} onClose={() => {}}
    source={createJoinInviteSource(peer, { resourceId: "wall", resourceName: "wall" })} />, host);
  (await vi.waitFor(() => button("join wall"))).click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not review or use this invite"));
  expect(host.textContent).not.toContain("you joined");
  expect(logs.join("\n")).toContain("invitation redemption failed");
  expect(logs.join("\n")).not.toContain(code);
  expect(logs.join("\n")).not.toContain(text);
});

it("shows the escaped invite title for a different app and never offers joining", async () => {
  const inspect = vi.fn(async () => ({ status: "unavailable" as const }));
  const redeem = vi.fn();
  const peer = { invites: { inspect, redeem } } as unknown as Peer;
  const title = "<img src=x onerror=alert(1)>";
  const text = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "other", code: "invite_secret_12345", title });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text={text} onClose={() => {}}
    source={createJoinInviteSource(peer, { resourceId: "wall" })} />, host);

  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent?.replace(/[\u2068\u2069]/g, ""))
    .toBe(`this invite is for ${title}. open it there to join.`));
  expect(host.querySelector('[role="alert"] img')).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
  expect(redeem).not.toHaveBeenCalled();
  expect(Array.from(host.querySelectorAll("button")).some(item => item.textContent?.startsWith("join"))).toBe(false);
});

it("uses the generic different-app message when no title hint is present", async () => {
  const inspect = vi.fn(async () => ({ status: "unavailable" as const }));
  const redeem = vi.fn();
  const peer = { invites: { inspect, redeem } } as unknown as Peer;
  const text = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "other", code: "invite_secret_12345" });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <JoinInvite text={text} onClose={() => {}}
    source={createJoinInviteSource(peer, { resourceId: "wall" })} />, host);

  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("this invite is for a different app."));
  expect(inspect).not.toHaveBeenCalled();
  expect(redeem).not.toHaveBeenCalled();
  expect(Array.from(host.querySelectorAll("button")).some(item => item.textContent?.startsWith("join"))).toBe(false);
});
