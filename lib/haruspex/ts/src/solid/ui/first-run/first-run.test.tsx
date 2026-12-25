// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { FirstRun, type FirstRunModel } from "./first-run.jsx";

describe("FirstRun", () => {
  it("does not offer restore and keeps busy and error feedback in the supplied model", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const [model, setModel] = createSignal<FirstRunModel>({ step: "choice" });
    const onAction = vi.fn();
    const dispose = render(() => <FirstRun model={model()} onAction={onAction} onNameChange={vi.fn()} />, host);
    expect(Array.from(host.querySelectorAll("button"), button => button.textContent)).toEqual(["create an identity"]);
    expect(host.querySelector("h2")?.textContent).toBe("set up your identity");

    setModel({ step: "restoring" });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("this app does not currently have a restore flow.");
    expect(host.querySelector("button")).toBeNull();

    setModel({ step: "error", message: "backup unavailable" });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("backup unavailable");
    host.querySelector("button")!.click();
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
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("enter a valid display name.");
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(true);
    setName("host choice");
    expect(input.value).toBe("host choice");
    dispose();
    host.remove();
  });

  it("shows the host's presence audience and reports a new choice, continue and back", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const onAction = vi.fn();
    const onAudienceChange = vi.fn();
    const dispose = render(() => (
      <FirstRun model={{ step: "presence", audience: "friends" }} onAction={onAction} onNameChange={vi.fn()} onAudienceChange={onAudienceChange} />
    ), host);
    const radios = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.map(radio => [radio.textContent, radio.getAttribute("aria-checked")])).toEqual([
      ["friends", "true"], ["everyone", "false"], ["nobody", "false"],
    ]);
    radios[2].click();
    expect(onAudienceChange).toHaveBeenCalledExactlyOnceWith("nobody");
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    const button = (label: string) => Array.from(host.querySelectorAll("button"))
      .find(b => (b.getAttribute("aria-label") ?? b.textContent) === label)!;
    button("continue").click();
    button("go back").click();
    expect(onAction.mock.calls).toEqual([["confirm-presence"], ["back"]]);
    dispose();
    host.remove();
  });
});
