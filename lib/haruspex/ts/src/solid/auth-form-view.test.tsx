// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthForm } from "./auth-form.js";
import { AuthFormView } from "./auth-form-view.jsx";

const translate = (key: string, ..._args: unknown[]) => key;

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

afterEach(() => {
  dispose?.();
  host?.remove();
});

function button(key: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === key);
  if (!found) throw new Error(`button not found: ${key}`);
  return found;
}

describe("shared auth form presentation", () => {
  it("renders registration fields and submits through the injected state", async () => {
    const submit = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => {
      const form = createAuthForm({ onSubmit: submit });
      return <AuthFormView form={form} translate={translate} />;
    }, host);
    expect(button("auth-sign-in").disabled).toBe(true);
    button("auth-create-one").click();
    const [username, invite] = Array.from(host.querySelectorAll("input"));
    username.value = "alice";
    username.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("auth-create-account").disabled).toBe(true);
    invite.value = "invite";
    invite.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(submit).toHaveBeenCalledWith({ username: "alice", inviteCode: "invite", mode: "register" });
  });

  it("locks registration during recovery and permits an explicit retry or sign-in", () => {
    const retry = vi.fn();
    const [loading, setLoading] = createSignal(false);
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => {
      const form = createAuthForm({ initialMode: "register", initialUsername: "alice" });
      return (
        <AuthFormView
          form={form}
          registrationRecovery
          loading={loading()}
          onRetryRegistration={retry}
          translate={translate}
        />
      );
    }, host);
    expect(Array.from(host.querySelectorAll("input")).every((input) => input.disabled)).toBe(true);
    expect(button("auth-create-account").disabled).toBe(true);
    setLoading(true);
    expect(button("auth-retry").disabled).toBe(true);
    setLoading(false);
    button("auth-retry").click();
    expect(retry).toHaveBeenCalledTimes(1);
    button("auth-sign-in-instead").click();
    expect(host.querySelector('[role="group"]')).toBeNull();
    expect(host.querySelectorAll("input")).toHaveLength(1);
  });
});
