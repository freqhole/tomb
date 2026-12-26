// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { createBootstrap } from "../../../peer/bootstrap/bootstrap.js";
import { createRemoteBootstrap } from "../../../peer/bootstrap/remote.js";
import type { BridgeReply, BridgeRequest } from "../../../peer/remote.js";
import { createBootstrapTestPorts } from "../../../testing/bootstrap/ports.js";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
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
    (item.getAttribute("aria-label") ?? item.textContent) === text)!;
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
