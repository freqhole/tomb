// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { FirstRun, type FirstRunModel } from "./first-run.jsx";

describe("FirstRun", () => {
  it("offers restore only with a backup handler and keeps busy and error feedback in the supplied model", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const [model, setModel] = createSignal<FirstRunModel>({ step: "choice" });
    const [restore, setRestore] = createSignal(false);
    const onAction = vi.fn();
    const dispose = render(() => <FirstRun model={model()} onAction={onAction} onNameChange={vi.fn()} onOpenBackup={restore() ? vi.fn() : undefined} />, host);
    expect(Array.from(host.querySelectorAll("button"), button => button.textContent)).toEqual(["create an identity"]);
    expect(host.querySelector("h2")?.textContent).toBe("set up your identity");
    setRestore(true);
    expect(Array.from(host.querySelectorAll("button"), button => button.textContent)).toEqual(["restore from a backup file", "create an identity"]);

    setModel({ step: "restoring" });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("please wait while this device is set up from your backup.");
    expect(host.querySelector("button")).toBeNull();

    setModel({ step: "error", message: "backup unavailable" });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("backup unavailable");
    const errorButtons = host.querySelectorAll<HTMLButtonElement>("button");
    expect(errorButtons).toHaveLength(2);
    expect(errorButtons[0].hasAttribute("data-primary")).toBe(false);
    errorButtons[1].click();
    expect(onAction).toHaveBeenLastCalledWith("retry");
    dispose();
    host.remove();
  });

  it("forwards controlled name updates and prevents submission of a blank name", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const [name, setName] = createSignal(" ");
    const onAction = vi.fn();
    const onNameChange = vi.fn(setName);
    const dispose = render(() => (
      <FirstRun model={{ step: "name", name: name() }} onAction={onAction} onNameChange={onNameChange} />
    ), host);
    const input = host.querySelector("input")!;
    const form = host.querySelector("form")!;
    const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(true);
    submit();
    expect(onAction).not.toHaveBeenCalled();

    input.value = "nancy";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onNameChange).toHaveBeenCalledWith("nancy");
    submit();
    expect(onAction).toHaveBeenCalledExactlyOnceWith("confirm-name");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("enter a display name.");
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(true);
    setName("host choice");
    expect(input.value).toBe("host choice");
    dispose();
    host.remove();
  });

  it("shows both privacy defaults and reports a new choice for each", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const onAction = vi.fn();
    const onAudienceChange = vi.fn();
    const onRequestsChange = vi.fn();
    const dispose = render(() => (
      <FirstRun model={{ step: "presence", audience: "friends" }} onAction={onAction} onNameChange={vi.fn()}
        onAudienceChange={onAudienceChange} onRequestsChange={onRequestsChange} />
    ), host);
    const radio = (label: string) => host.querySelector<HTMLButtonElement>(`[role="radio"][aria-label="${label}"]`)!;
    expect(radio("allow").getAttribute("aria-checked")).toBe("true");
    expect(radio("friends").getAttribute("aria-checked")).toBe("true");
    expect(radio("everyone").textContent).toContain("only friends can see you online for now.");
    radio("do not allow").click();
    radio("nobody").click();
    expect(onRequestsChange).toHaveBeenCalledExactlyOnceWith("not_allowed");
    expect(onAudienceChange).toHaveBeenCalledExactlyOnceWith("nobody");
    const button = (label: string) => Array.from(host.querySelectorAll("button"))
      .find(b => (b.getAttribute("aria-label") ?? b.textContent) === label)!;
    button("create identity").click();
    button("go back").click();
    expect(onAction.mock.calls).toEqual([["confirm-presence"], ["back"]]);
    dispose();
    host.remove();
  });
});
