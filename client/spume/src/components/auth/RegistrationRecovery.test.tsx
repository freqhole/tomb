// @vitest-environment jsdom

import { render } from "solid-js/web";
import type { JSX } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeWebauthnTransport, FAKE_CREDENTIAL } from "@freqhole/haruspex/testing/vitest";
import { loginWithPasskey, registerWithPasskey } from "@freqhole/haruspex/webauthn";
import { authenticate } from "../../app/services/remotes/authService";
import { ReauthModal } from "./ReauthModal";

vi.mock("../../app/services/remotes/authService", () => ({
  authenticate: vi.fn(), isWebAuthnAvailable: () => false,
}));
vi.mock("../overlays/Modal", () => ({
  Modal: (props: { children?: JSX.Element }) => props.children,
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement;
afterEach(() => { dispose?.(); host?.remove(); vi.restoreAllMocks(); });

function button(text: string): HTMLButtonElement {
  const result = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.trim() === text);
  if (!result) throw new Error(`button missing: ${text}`);
  return result;
}
function input(placeholder: string, value: string) {
  const field = host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
  if (!field) throw new Error(`input missing: ${placeholder}`);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("rendered registration recovery", () => {
  it.each(["retry", "expiry", "lost response"] as const)("%s uses the shared completion without making another passkey", async (scenario) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const createCredential = vi.fn(async () => FAKE_CREDENTIAL);
    const getCredential = vi.fn(async () => FAKE_CREDENTIAL);
    const deps = { origin: "https://hub.example", createCredential, getCredential };
    const transport = createFakeWebauthnTransport();
    const finish = vi.spyOn(transport, "registerFinish");
    if (scenario === "lost response") finish.mockRejectedValueOnce(new Error("response lost after commit"));
    else finish.mockResolvedValueOnce({ success: false, error: "account write failed" });
    if (scenario === "expiry") finish.mockResolvedValueOnce({
      success: false, error: "invalid or expired completion", retryable: false,
    });
    vi.mocked(authenticate).mockImplementation((_url, data) => data.mode === "register"
      ? registerWithPasskey(transport, data, deps)
      : loginWithPasskey(transport, { username: data.username }, deps));
    const onSuccess = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <ReauthModal isOpen baseUrl="https://hub.example" remoteName="hub"
      onClose={() => {}} onSuccess={onSuccess} />, host);
    input("enter your username", "alice");
    button("create one").click();
    input("enter your invite code", "join");
    button("create account").click();
    await vi.waitFor(() => expect(button("retry registration").disabled).toBe(false));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>('input[placeholder="enter your username"]')?.value).toBe("alice");
    if (scenario === "lost response") {
      button("sign in instead").click();
      button("sign in").click();
      await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
      expect(finish).toHaveBeenCalledOnce();
      expect(getCredential).toHaveBeenCalledOnce();
    } else {
      button("retry registration").click();
      if (scenario === "retry") {
        await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
        expect(finish.mock.calls[1][0]).toEqual(finish.mock.calls[0][0]);
      } else {
        await vi.waitFor(() => expect(host.textContent).toContain("invalid or expired completion"));
        expect(Array.from(host.querySelectorAll("button")).some((item) => item.textContent?.trim() === "retry registration")).toBe(false);
        button("sign in instead").click();
        expect(host.querySelector<HTMLInputElement>('input[placeholder="enter your username"]')?.value).toBe("alice");
        expect(onSuccess).not.toHaveBeenCalled();
      }
    }
    expect(createCredential).toHaveBeenCalledOnce();
    expect(transport.registerStart).toHaveBeenCalledOnce();
  });
});
