// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { Bootstrap, BootstrapState } from "../../../peer/bootstrap/bootstrap.js";
import { shareFragment } from "../../../share/codec.js";
import { FirstRunFlow } from "./first-run-flow.jsx";

it.each(["create", "link"] as const)("resumes a real peer invite after reload and %s, including unreachable", async branch => {
  const fragment = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", code: "invite_secret_12345", title: "wall",
  });

  const oldUrl = location.href;
  history.replaceState(null, "", `/setup${fragment}`);
  let phase: "empty" | "ready" = "empty";
  let online = false;
  const changes = new Set<() => void>();
  const inspect = vi.fn(async () => online ? { status: "available", role: "viewer", bound: false } : { status: "unreachable" });
  const redeem = vi.fn(async () => online ? { status: "joined", role: "member" } : { status: "unreachable" });
  const peer = {
    invites: { inspect, redeem },
    snapshot: async () => ({ connection: online ? "online" : "connecting" }),
    subscribe: (listener: () => void) => { changes.add(listener); return () => changes.delete(listener); },
  };
  const listeners = new Set<(state: BootstrapState) => void>();
  const state = () => phase === "ready" ? { phase, peer } : { phase };
  const ready = async () => {
    phase = "ready";
    for (const listener of listeners) listener(state() as BootstrapState);
    return { ok: true };
  };
  const bootstrap = {
    state, subscribe: (listener: (state: BootstrapState) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    capabilities: () => ({ connectExisting: true, restore: false }),
    open: async () => ({ ok: true }), cancel: async () => ({ ok: true }),
    createIdentity: ready, connectExisting: ready,
  } as unknown as Bootstrap;
  const host = document.body.appendChild(document.createElement("div"));
  const mount = () => render(() => <FirstRunFlow bootstrap={bootstrap} inviteResource={{ resourceId: "wall" }}>
    {() => <p>ready</p>}
  </FirstRunFlow>, host);
  const normalize = (text: string) => text.replace(/[\u2068\u2069]/g, "");
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item =>
    normalize(item.getAttribute("aria-label") ?? item.textContent ?? "") === text)!;
  let dispose = mount();
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("set up this device first"));
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(button("create an identity")).toBeDefined());
    if (branch === "create") {
      button("create an identity").click();
      const input = host.querySelector<HTMLInputElement>("input[required]")!;
      input.value = "rollo";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      button("create identity").click();
    } else button("link to an existing identity").click();
    await vi.waitFor(() => expect(button("join wall"), host.textContent ?? "").toBeDefined());
    expect(host.querySelector("textarea")?.value).toBe(fragment);
    expect(host.textContent).toContain("not yet checked");
    expect(inspect).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
    button("join wall").click();
    await vi.waitFor(() => expect(normalize(host.textContent ?? "")).toContain("your request is saved on this device"));
    expect(redeem).toHaveBeenCalledExactlyOnceWith({
      authority: `ed25519-v1:${"a".repeat(64)}`, resource: "wall", code: "invite_secret_12345",
    });
    button("done").click();
    await vi.waitFor(() => expect(host.textContent).toContain("ready"));
    expect(localStorage.getItem("haruspex.pending-invite")).toBeNull();
    expect(localStorage.getItem("haruspex.waiting-invites")).toBe(JSON.stringify([fragment]));
    if (branch === "link") dispose();
    online = true;
    if (branch === "link") dispose = mount();
    else for (const listener of changes) listener();
    await vi.waitFor(() => expect(localStorage.getItem("haruspex.waiting-invites")).toBe("[]"));
    expect(redeem).toHaveBeenCalledTimes(2);
    expect(inspect).not.toHaveBeenCalled();
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.textContent).toContain("ready"));
    expect(localStorage.getItem("haruspex.pending-invite")).toBeNull();
  } finally {
    vi.restoreAllMocks();
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    localStorage.removeItem("haruspex.waiting-invites");
    history.replaceState(null, "", oldUrl);
  }
});

it("uses the real peer source by default when the host has no resource", async () => {
  const fragment = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", code: "invite_secret_12345", title: "wall",
  });
  const oldUrl = location.href;
  history.replaceState(null, "", `/setup${fragment}`);
  const peer = {
    snapshot: async () => ({ connection: "online" }),
    subscribe: () => () => {},
    invites: {
      inspect: vi.fn(async () => ({ status: "available", role: "viewer", bound: false })),
      redeem: vi.fn(async () => ({ status: "joined", role: "member" })),
    },
  };
  const bootstrap = {
    state: () => ({ phase: "ready", peer }), subscribe: () => () => {},
    open: async () => ({ ok: true }), cancel: async () => ({ ok: true }),
  } as unknown as Bootstrap;
  const host = document.body.appendChild(document.createElement("div"));
  const mount = () => render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>ready</p>}</FirstRunFlow>, host);
  let dispose = mount();
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("not yet checked"));
    expect(host.querySelector("textarea")?.value).toBe(fragment);
    expect(peer.invites.inspect).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>("button[data-back]")!.click();
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(fragment));
    expect(peer.invites.redeem).not.toHaveBeenCalled();
    const button = (text: RegExp) => Array.from(host.querySelectorAll("button")).find(item =>
      text.test(item.textContent?.replace(/[\u2068\u2069]/g, "") ?? ""));
    await vi.waitFor(() => expect(button(/^join wall$/)).toBeDefined());
    button(/^join wall$/)!.click();
    await vi.waitFor(() => expect(button(/^done$/)).toBeDefined());
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("storage failed"); });
    button(/^done$/)!.click();
    expect(host.textContent).toContain("this device could not remove the saved invite");
    expect(localStorage.getItem("haruspex.pending-invite")).toBe(fragment);
  } finally {
    vi.restoreAllMocks();
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});

it("blocks a mismatched host resource without dialing it", async () => {
  const fragment = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "garden", code: "invite_secret_12345",
    title: "garden", inviter: { name: "sluggo", key: "b".repeat(64) },
  });
  const oldUrl = location.href;
  history.replaceState(null, "", `/setup${fragment}`);
  const peer = {
    invites: {
      inspect: vi.fn(async () => ({ status: "available", role: "viewer", bound: false })),
      redeem: vi.fn(async () => ({ status: "joined", role: "member" })),
    },
  };
  const bootstrap = {
    state: () => ({ phase: "ready", peer }), subscribe: () => () => {},
    open: async () => ({ ok: true }), cancel: async () => ({ ok: true }),
    capabilities: () => ({ connectExisting: false, restore: false }),
  } as unknown as Bootstrap;
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}
    inviteResource={{ resourceId: "wall" }}>{() => <p>ready</p>}</FirstRunFlow>, host);
  try {
    await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain(
      "this invite is for garden. open it there to join.",
    ));
    expect(host.textContent).not.toContain("opaque-private-resource-id");
    expect(peer.invites.inspect).not.toHaveBeenCalled();
    expect(peer.invites.redeem).not.toHaveBeenCalled();
  } finally {
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});
