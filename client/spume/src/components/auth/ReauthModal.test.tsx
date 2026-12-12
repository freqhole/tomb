// @vitest-environment jsdom

import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "../../app/services/remotes/authService";
import { ReauthModal } from "./ReauthModal";

vi.mock("../../app/services/remotes/authService", () => ({
  authenticate: vi.fn(),
  isWebAuthnAvailable: () => false,
}));
vi.mock("../overlays/Modal", () => ({
  Modal: (props: { children: JSX.Element; onClose: () => void }) => (
    <div>
      <button onClick={() => props.onClose()}>close</button>
      {props.children}
    </div>
  ),
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

afterEach(() => {
  dispose?.();
  host?.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function mount(onSuccess: () => void, onClose: () => void) {
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <ReauthModal
        isOpen
        baseUrl="https://example.test"
        remoteName="home"
        onSuccess={onSuccess}
        onClose={onClose}
      />
    ),
    host
  );
  const username = host.querySelector<HTMLInputElement>(
    'input[placeholder="enter your username"]'
  )!;
  username.value = "alice";
  username.dispatchEvent(new Event("input", { bubbles: true }));
}

function submit() {
  host
    .querySelector("form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("ReauthModal", () => {
  it("guards closing while authenticating and reports success once", async () => {
    let resolveAuth!: (result: { success: boolean }) => void;
    vi.mocked(authenticate).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        })
    );
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    mount(onSuccess, onClose);
    submit();
    host.querySelector("button")!.click();
    expect(onClose).not.toHaveBeenCalled();
    expect(authenticate).toHaveBeenCalledWith("https://example.test", {
      username: "alice",
      inviteCode: undefined,
      mode: "login",
    });
    resolveAuth({ success: true });
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    host.querySelector("button")!.click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("displays and logs a failure, then clears it on successful retry", async () => {
    vi.mocked(authenticate)
      .mockResolvedValueOnce({ success: false, error: "session expired" })
      .mockResolvedValueOnce({ success: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const onSuccess = vi.fn();
    mount(onSuccess, vi.fn());
    submit();
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("session expired")
    );
    expect(log).toHaveBeenCalledWith("re-authentication failed:", expect.any(Error));
    expect(onSuccess).not.toHaveBeenCalled();
    submit();
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
