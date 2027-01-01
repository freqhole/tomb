// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import { createLychgateClientDouble, createLychgateSelectionDouble } from "../../../testing/doubles/lychgate-doubles.js";
import { createAuthForm } from "../../auth/auth-form.js";
import { HxAuthForm } from "./auth-form.jsx";
import { HxLychgateAccountPanel } from "./lychgate-account.jsx";
import { HxLychgateSelector } from "./lychgate-selector.jsx";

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

  it("wraps the lychgate selector in a classed root", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxLychgateSelector selection={createLychgateSelectionDouble()} class="caller-hubs" />, host);
    const root = host.querySelector(".hx-lychgate-selector");
    expect(root?.classList.contains("caller-hubs")).toBe(true);
    expect(root?.querySelector("section")).not.toBeNull();
    dispose();
  });

  it("merges default lychgate account classes with caller classes", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxLychgateAccountPanel client={createLychgateClientDouble({ whoami: "pending" })} onError={() => {}} class="caller-account" />, host);
    const root = host.querySelector("section.hx-lychgate-account");
    expect(root?.classList.contains("caller-account")).toBe(true);
    expect(root?.querySelector("button[type=submit]")?.classList.contains("hx-button--primary")).toBe(true);
    dispose();
  });
});
