// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { createBootstrap } from "../../../peer/bootstrap/bootstrap.js";
import { createRemoteBootstrap } from "../../../peer/bootstrap/remote.js";
import type { BridgeReply, BridgeRequest } from "../../../peer/remote.js";
import { createBootstrapTestPorts } from "../../../testing/bootstrap/ports.js";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { shareFragment } from "../../../share/codec.js";
import { FirstRunFlow } from "./first-run-flow.jsx";

it("renders a remote bootstrap and hands its ready peer to children", async () => {
  const capabilities = { connectExisting: true, restore: false };
  let phase = "empty";
  const call = vi.fn((request: BridgeRequest): BridgeReply => {
    if (request.method === "bootstrap_state") return { ok: true, value: { phase, capabilities } };
    if (request.method === "bootstrap_create_identity") {
      phase = "ready";
      return { ok: true, value: null };
    }
    if (request.method === "bootstrap_cancel") return { ok: true, value: null };
    throw new Error(`unexpected call: ${request.method}`);
  });
  const bootstrap = createRemoteBootstrap(createLoopbackChannel(call));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>remote ready</p>}</FirstRunFlow>, host);
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === text);
  try {
    await vi.waitFor(() => expect(button("create an identity")).toBeDefined());
    button("create an identity")!.click();
    const input = host.querySelector<HTMLInputElement>("input[required]")!;
    input.value = "nancy";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const bio = host.querySelector("textarea")!;
    bio.value = "collects records";
    bio.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "bootstrap_create_identity" }));
    host.querySelector<HTMLButtonElement>('[role="radio"][aria-label="do not allow"]')!.click();
    host.querySelector<HTMLButtonElement>('[role="radio"][aria-label="nobody"]')!.click();
    button("create identity")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("remote ready"));
    expect(call).toHaveBeenCalledWith({
      method: "bootstrap_create_identity",
      params: { name: "nancy", bio: "collects records", settings: { presenceAudience: "nobody", requests: "not_allowed" } },
    });
  } finally {
    dispose();
    host.remove();
  }
});

it("does not show a busy error when a link is cancelled before its offer", async () => {
  const { ports } = createBootstrapTestPorts("nancy.phone");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bootstrap = createBootstrap({ ...ports, generate: async () => { await gate; return ports.generate(); } });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>ready</p>}</FirstRunFlow>, host);
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === text);
  try {
    await vi.waitFor(() => expect(button("link to an existing identity")).toBeDefined());
    button("link to an existing identity")!.click();
    await vi.waitFor(() => expect(button("cancel")).toBeDefined());
    expect(host.textContent).toContain("after linking, this device uses the existing profile.");
    button("cancel")!.click();
    release();
    await vi.waitFor(() => expect(button("create an identity")).toBeDefined());
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    release();
    dispose();
    host.remove();
  }
});

it("forwards the first-run draft when linking and explains the existing profile", async () => {
  const { ports } = createBootstrapTestPorts("nancy.phone");
  const bootstrap = createBootstrap(ports);
  const connect = vi.spyOn(bootstrap, "connectExisting").mockResolvedValue({ ok: false, reason: "link_unavailable" });
  vi.spyOn(bootstrap, "capabilities").mockReturnValue({ connectExisting: true, restore: false });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>ready</p>}</FirstRunFlow>, host);
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item =>
    (item.getAttribute("aria-label") ?? item.textContent)?.replace(/[\u2068\u2069]/g, "") === text)!;
  try {
    await vi.waitFor(() => expect(button("create an identity")).toBeDefined());
    button("create an identity").click();
    const name = host.querySelector<HTMLInputElement>("input[required]")!;
    name.value = "nancy";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    const bio = host.querySelector("textarea")!;
    bio.value = "collects records";
    bio.dispatchEvent(new Event("input", { bubbles: true }));
    button("go back").click();
    button("link to an existing identity").click();
    expect(connect).toHaveBeenCalledExactlyOnceWith({ name: "nancy", bio: "collects records" });
  } finally {
    dispose();
    host.remove();
  }
});

it.each(["create", "link"] as const)("keeps an opened invite through reload and %s", async branch => {
  const fragment = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "app:wall", code: "invite_secret_12345",
    title: "wall", inviter: { name: "nancy", key: "b".repeat(64) },
  });
  const oldUrl = location.href;
  history.replaceState({ existing: true }, "", `/setup?existing=1${fragment}`);
  const capabilities = { connectExisting: true, restore: false };
  let phase = "empty";
  const call = vi.fn((request: BridgeRequest): BridgeReply => {
    if (request.method === "bootstrap_state") return { ok: true, value: { phase, capabilities } };
    if (request.method === "bootstrap_create_identity") {
      phase = "ready";
      return { ok: true, value: null };
    }
    if (request.method === "bootstrap_connect_existing") {
      phase = "linking";
      return { ok: true, value: "link-offer" };
    }
    if (request.method === "bootstrap_cancel") return { ok: true, value: null };
    throw new Error(`unexpected call: ${request.method}`);
  });
  const join = vi.fn(async () => true);
  const inspect = vi.fn(async () => ({ resource: "wall", role: "member", join }));
  const host = document.body.appendChild(document.createElement("div"));
  const mount = () => {
    const bootstrap = createRemoteBootstrap(createLoopbackChannel(call));
    return render(() => <FirstRunFlow bootstrap={bootstrap}
      inviteSource={branch === "link" ? () => ({ inspect }) : { inspect }}>{() => <p>ready</p>}</FirstRunFlow>, host);
  };
  let dispose = mount();
  const button = (text: string) => Array.from(host.querySelectorAll("button")).find(item =>
    (item.getAttribute("aria-label") ?? item.textContent)?.replace(/[\u2068\u2069]/g, "") === text)!;
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("nancy"));
    expect(location.hash).toBe("");
    expect(location.search).toBe("?existing=1");
    expect(history.state).toEqual({ existing: true });
    expect(host.textContent).toContain("set up this device first");
    expect(inspect).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();

    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.textContent).toContain("set up this device first"));
    if (branch === "create") {
      button("create an identity").click();
      const input = host.querySelector<HTMLInputElement>("input[required]")!;
      input.value = "rollo";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      button("create identity").click();
    } else {
      button("link to an existing identity").click();
      await vi.waitFor(() => expect(host.textContent).toContain("after linking, this device uses the existing profile"));
      dispose();
      phase = "ready";
      dispose = mount();
    }
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(fragment));
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledWith(fragment));
    expect(join).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("ready");
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(fragment));
    host.querySelector<HTMLButtonElement>("button[data-back]")!.click();
    expect(host.textContent).toContain("ready");
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(fragment));
    await vi.waitFor(() => expect(button("join wall")).toBeDefined());
    button("join wall").click();
    await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("you joined wall"));
    button("done").click();
    dispose();
    dispose = mount();
    await vi.waitFor(() => expect(host.textContent).toContain("ready"));
    expect(host.querySelector("textarea")).toBeNull();
  } finally {
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});

it("leaves unrelated hash routes alone", () => {
  const oldUrl = location.href;
  history.replaceState(null, "", "/setup#settings");
  const { ports } = createBootstrapTestPorts("nancy.phone");
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={createBootstrap(ports)}>{() => null}</FirstRunFlow>, host);
  try {
    expect(location.hash).toBe("#settings");
  } finally {
    dispose();
    host.remove();
    history.replaceState(null, "", oldUrl);
  }
});

it("reviews an invite hash on an already set-up host without redeeming it", async () => {
  const oldUrl = location.href;
  history.replaceState(null, "", "/hello?existing=1");
  const code = "old_host_invite_secret";
  const fragment = shareFragment({ kind: "invite", nodeId: "a".repeat(64), resourceId: "wall", title: "wall", code });
  const call = vi.fn((request: BridgeRequest): BridgeReply => {
    if (request.method === "bootstrap_state") return { ok: true, value: { phase: "ready", capabilities: { connectExisting: true, restore: false } } };
    if (request.method === "invites_inspect") return { ok: true, value: { status: "available", role: "viewer", bound: false } };
    if (request.method === "bootstrap_cancel") return { ok: true, value: null };
    throw new Error(`unexpected call: ${request.method}`);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const bootstrap = createRemoteBootstrap(createLoopbackChannel(call));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>ready</p>}</FirstRunFlow>, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("ready"));
    history.replaceState(null, "", `/hello?existing=1${fragment}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await vi.waitFor(() => expect(host.textContent?.replace(/[\u2068\u2069]/g, "")).toContain("join wall"));
    expect(location.hash).toBe("");
    expect(location.search).toBe("?existing=1");
    expect(call).toHaveBeenCalledWith({ method: "invites_inspect", params: {
      authority: `ed25519-v1:${"a".repeat(64)}`, resource: "wall", code,
    } });
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "invites_redeem" }));
  } finally {
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});

it.each(["available", "unavailable"] as const)("uses a generic app label and keeps a second invite with storage %s", async storage => {
  const first = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "opaque-private-resource-id", code: "first_invite_secret",
    inviter: { name: "nancy", key: "b".repeat(64) },
  });
  const second = shareFragment({
    kind: "invite", nodeId: "a".repeat(64), resourceId: "another-id", code: "second_invite_secret",
    title: "garden", inviter: { name: "sluggo", key: "b".repeat(64) },
  });
  const oldUrl = location.href;
  history.replaceState(null, "", `/setup${first}`);
  const capabilities = { connectExisting: true, restore: false };
  let phase = "empty";
  const call = (request: BridgeRequest): BridgeReply => {
    if (request.method === "bootstrap_state") return { ok: true, value: { phase, capabilities } };
    if (request.method === "bootstrap_connect_existing") { phase = "ready"; return { ok: true, value: "offer" }; }
    if (request.method === "bootstrap_cancel") return { ok: true, value: null };
    throw new Error(`unexpected call: ${request.method}`);
  };
  const bootstrap = createRemoteBootstrap(createLoopbackChannel(call));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <FirstRunFlow bootstrap={bootstrap}>{() => <p>ready</p>}</FirstRunFlow>, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("nancy"));
    expect(host.textContent).toContain("app");
    expect(host.textContent).not.toContain("opaque-private-resource-id");

    const save = storage === "unavailable"
      ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage failed"); })
      : undefined;
    history.replaceState(null, "", `/setup${second}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await vi.waitFor(() => expect(host.textContent).toContain("sluggo"));
    expect(location.hash).toBe("");
    expect(localStorage.getItem("haruspex.pending-invite")).toBe(storage === "available" ? second : null);
    save?.mockRestore();
    expect(host.textContent).toContain("garden");

    history.replaceState(null, "", "/setup#settings");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(host.textContent).toContain("sluggo");
    Array.from(host.querySelectorAll("button")).find(item => item.textContent === "link to an existing identity")!.click();
    await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(second));
  } finally {
    vi.restoreAllMocks();
    dispose();
    host.remove();
    localStorage.removeItem("haruspex.pending-invite");
    history.replaceState(null, "", oldUrl);
  }
});
