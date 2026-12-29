// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { HxKnockRequestFields } from "./knock-request-fields.jsx";

describe("HxKnockRequestFields", () => {
  it("merges default slot classes with caller classes", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <HxKnockRequestFields idPrefix="k" classes={{ container: "c-container", input: "c-input", message: "c-message" }} />
    ), host);
    const container = host.querySelector(".hx-knock-fields");
    expect(container?.classList.contains("c-container")).toBe(true);
    expect(host.querySelector("#k-username")?.className).toBe("hx-knock-fields__input c-input");
    expect(host.querySelector("#k-message")?.className).toBe("hx-knock-fields__message c-message");
    expect(host.querySelector(".hx-knock-fields__description")).not.toBeNull();
    expect(host.querySelectorAll(".hx-knock-fields__label")).toHaveLength(2);
    expect(host.querySelector("textarea")?.placeholder).toContain("only the admin would know");
    dispose();
  });

  it("names the admin of the resource in the message hint", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxKnockRequestFields idPrefix="k" resource="freqhole" />, host);
    expect(host.querySelector("textarea")?.placeholder).toMatch(/only the \u2068?freqhole\u2069? admin would know/);
    dispose();
  });

  it("forwards controlled message updates and applies the optional limit only to the textarea", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const [message, setMessage] = createSignal("draft");
    const onMessageChange = vi.fn((value: string) => setMessage(value));
    const dispose = render(() => (
      <HxKnockRequestFields
        idPrefix="k"
        initialUsername="fritzi"
        message={message()}
        onMessageChange={onMessageChange}
        maxMessageLength={12}
      />
    ), host);

    const input = host.querySelector("input")!;
    const textarea = host.querySelector("textarea")!;
    expect(input.hasAttribute("maxlength")).toBe(false);
    expect(textarea.maxLength).toBe(12);
    expect(textarea.value).toBe("draft");
    textarea.value = "edited draft";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onMessageChange).toHaveBeenCalledWith("edited draft");
    setMessage("");
    expect(textarea.value).toBe("");
    expect(input.value).toBe("fritzi");
    dispose();
    host.remove();
  });
});
