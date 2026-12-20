// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import { KnockRequestFields } from "./knock-request-fields.jsx";

describe("access request fields", () => {
  it("uses injected labels and classes with independent form identifiers", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <>
        <KnockRequestFields
          idPrefix="first"
          initialUsername="alice"
          translate={(key: string, ..._args: unknown[]) => key}
          classes={{ input: "custom-input" }}
        />
        <KnockRequestFields idPrefix="second" />
      </>
    ), host);
    const name = host.querySelector<HTMLInputElement>("#first-username")!;
    const message = host.querySelector<HTMLTextAreaElement>("#first-message")!;
    expect(name.value).toBe("alice");
    expect(name.className).toBe("custom-input");
    expect(host.querySelector('label[for="first-username"]')?.textContent).toBe("knock-request-name");
    expect(host.querySelector('label[for="first-message"]')?.textContent).toBe("knock-request-message");
    expect(host.querySelector("#second-username")).not.toBeNull();
    expect(message.value).toBe("");
    expect(message.hasAttribute("maxlength")).toBe(false);
    name.value = "bob";
    message.value = "hello";
    message.dispatchEvent(new Event("input", { bubbles: true }));
    expect(name.value).toBe("bob");
    expect(message.value).toBe("hello");
    dispose();
  });
});
