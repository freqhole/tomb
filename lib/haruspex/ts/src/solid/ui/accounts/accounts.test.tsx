// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import { createHubClientDouble, createHubSelectionDouble } from "../../../testing/doubles/hub-doubles.js";
import { createAuthForm } from "../../auth/auth-form.js";
import { HxAuthForm } from "./auth-form.jsx";
import { HxHubAccountPanel } from "./hub-account.jsx";
import { HxHubSelector } from "./hub-selector.jsx";

describe("accounts ui classes", () => {
  it("merges default auth form classes with caller classes", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxAuthForm form={createAuthForm()} class="caller-form" hasPasskeyAction />, host);
    const root = host.querySelector(".hx-auth-form");
    expect(root?.classList.contains("caller-form")).toBe(true);
    expect(root?.querySelector("button[type=submit]")?.classList.contains("hx-button--primary")).toBe(true);
    expect(root?.querySelector("button[type=button].hx-button")?.classList.contains("hx-button--secondary")).toBe(true);
    dispose();
  });

  it("wraps the hub selector in a classed root", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxHubSelector selection={createHubSelectionDouble()} class="caller-hubs" />, host);
    const root = host.querySelector(".hx-hub-selector");
    expect(root?.classList.contains("caller-hubs")).toBe(true);
    expect(root?.querySelector("section")).not.toBeNull();
    dispose();
  });

  it("merges default hub account classes with caller classes", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxHubAccountPanel client={createHubClientDouble({ whoami: "pending" })} onError={() => {}} class="caller-account" />, host);
    const root = host.querySelector("section.hx-hub-account");
    expect(root?.classList.contains("caller-account")).toBe(true);
    expect(root?.querySelector("button[type=submit]")?.classList.contains("hx-button--primary")).toBe(true);
    dispose();
  });
});
