// @vitest-environment jsdom

import { createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UiI18nProvider } from "../ui/i18n/context.jsx";
import { createAuthForm } from "./auth-form.js";
import { AuthFormView } from "./auth-form-view.jsx";

const translate = (key: string, ..._args: unknown[]) => key;
const keyed = (view: () => JSX.Element) => <UiI18nProvider translate={translate}>{view()}</UiI18nProvider>;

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
    dispose = render(() => keyed(() => {
      const form = createAuthForm({ onSubmit: submit });
      return <AuthFormView form={form} />;
    }), host);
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
    dispose = render(() => keyed(() => {
      const form = createAuthForm({ initialMode: "register", initialUsername: "alice" });
      return (
        <AuthFormView
          form={form}
          registrationRecovery
          loading={loading()}
          onRetryRegistration={retry}
        />
      );
    }), host);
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

  it("keeps host button slots and the shared layout usable without the battery theme", () => {
    const passkey = vi.fn();
    const [loading, setLoading] = createSignal(false);
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => keyed(() => (
      <AuthFormView
        form={createAuthForm({ initialUsername: "alice", onPasskeyClick: passkey, loading })}
        class="host-auth"
        components={{
          Button: props => <button type={props.type} class={props.class} data-variant={props.variant}
            onClick={props.onClick} disabled={props.disabled}>{props.children}</button>,
        }}
        loading={loading()}
        hasPasskeyAction
        passkeyAvailable
      />
    )), host);
    const root = host.querySelector<HTMLElement>(".hx-auth-view.host-auth");
    expect(root?.style.display).toBe("grid");
    expect(root?.querySelector("form")?.style.display).toBe("grid");
    expect(root?.querySelector(".hx-auth-view__passkey-info")?.textContent).toBe("auth-passkey-login-info");
    const passkeyButton = button("auth-passkey");
    expect(passkeyButton.dataset.variant).toBe("secondary");
    expect(passkeyButton.classList.contains("hx-auth-view__action")).toBe(true);
    passkeyButton.click();
    expect(passkey).toHaveBeenCalledWith({ mode: "login", username: "alice" });
    setLoading(true);
    expect(passkeyButton.disabled).toBe(true);
    expect(button("auth-create-one").disabled).toBe(true);
  });
});
