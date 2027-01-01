// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthForm } from "./AuthForm";

vi.mock("../../app/services/remotes/authService", () => ({
  isWebAuthnAvailable: () => false,
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

afterEach(() => {
  dispose?.();
  host?.remove();
});

describe("AuthForm", () => {
  it("uses the suggested username and submits the current registration fields", () => {
    const onSubmit = vi.fn();
    const onModeChange = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => <AuthForm initialUsername="alice" onSubmit={onSubmit} onModeChange={onModeChange} />,
      host
    );

    expect(
      host.querySelector<HTMLInputElement>('input[placeholder="enter your username"]')?.value
    ).toBe("alice");
    const toggle = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "create one"
    );
    toggle?.click();
    expect(onModeChange).toHaveBeenCalledWith("register");

    const invite = host.querySelector<HTMLInputElement>(
      'input[placeholder="enter your invite code"]'
    );
    expect(invite).not.toBeNull();
    invite!.value = "invite";
    invite!.dispatchEvent(new Event("input", { bubbles: true }));
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onSubmit).toHaveBeenCalledWith({
      username: "alice",
      inviteCode: "invite",
      mode: "register",
    });
  });

  it("uses the latest callback and blocks submission while loading", () => {
    const first = vi.fn();
    const second = vi.fn();
    const [callback, setCallback] = createSignal(first);
    const [loading, setLoading] = createSignal(false);
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => <AuthForm initialUsername="alice" loading={loading()} onSubmit={callback()} />,
      host
    );
    const submit = () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    setCallback(() => second);
    submit();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    setLoading(true);
    submit();
    expect(second).toHaveBeenCalledOnce();
  });
});
