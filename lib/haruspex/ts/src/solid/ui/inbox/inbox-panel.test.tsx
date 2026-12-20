// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { createUiTranslator, ENGLISH_CATALOG } from "../../../i18n/index.js";
import { HxInboxPanel } from "./inbox-panel.jsx";

describe("inbox panel ui classes", () => {
  it("wraps the inbox panel in a classed root", () => {
    const host = document.createElement("div");
    const dispose = render(() => <HxInboxPanel input={{}} class="caller-inbox" />, host);
    const root = host.querySelector(".hx-inbox-panel");
    expect(root?.classList.contains("caller-inbox")).toBe(true);
    expect(root?.querySelector("section nav")).not.toBeNull();
    expect(root?.textContent).toContain("no friends");
    dispose();
  });

  it("translates panel chrome and replaces tab content while loading or in error", () => {
    const translate = createUiTranslator({
      locale: "fr",
      catalogs: {
        "en-US": [ENGLISH_CATALOG],
        fr: [`
inbox-panel = boîte de réception
inbox-tabs = onglets
inbox-tab-requests = demandes
inbox-empty-shares = aucun partage
inbox-loading = chargement
inbox-open = ouvrir
`],
      },
    });
    const [loading, setLoading] = createSignal(true);
    const [error, setError] = createSignal<string | undefined>("host error");
    const onAction = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <HxInboxPanel
        input={{ requests: [{ id: "one", rev: 2, title: "friend request", kind: "friend-request", safe: true, action: "open" }] }}
        initialTab="requests"
        translate={translate}
        loading={loading()}
        error={error()}
        onAction={onAction}
      />
    ), host);
    try {
      expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("boîte de réception");
      expect(host.querySelector("nav")?.getAttribute("aria-label")).toBe("onglets");
      expect(host.querySelector('[aria-current="page"]')?.textContent).toBe("demandes");
      expect(host.querySelector('[role="status"]')?.textContent).toBe("chargement");
      expect(host.querySelector('[role="alert"], ul')).toBeNull();
      setLoading(false);
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("host error");
      expect(host.querySelector('[role="status"], ul')).toBeNull();
      setError(undefined);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelector("strong")?.textContent).toBe("friend request");
      const action = host.querySelector<HTMLButtonElement>("li button");
      expect(action?.textContent).toBe("ouvrir");
      action?.click();
      expect(onAction).toHaveBeenCalledWith("one", "open", 2);
      Array.from(host.querySelectorAll<HTMLButtonElement>("nav button")).find(button => button.textContent === "shares")?.click();
      expect(host.querySelector("section > p")?.textContent).toBe("aucun partage");
    } finally {
      dispose();
      host.remove();
    }
  });
});
