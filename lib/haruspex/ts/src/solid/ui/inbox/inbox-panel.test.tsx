// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { createUiTranslator, defaultUiTranslator, ENGLISH_CATALOG } from "../../../i18n/index.js";
import { withRequestProfile } from "../../../panel/view-models/add-friend.js";
import { memorySource } from "../list/source.js";
import { InboxList } from "./inbox-list.jsx";
import { HxInboxPanel } from "./inbox-panel.jsx";
import { UiI18nProvider } from "../i18n/context.jsx";

it("renders the supplied private join card on the existing inbox detail row", () => {
  const host = document.createElement("div");
  const dispose = render(() => <InboxList
    entry={{
      id: "admin-event:receipt", kind: "admin-event", category: "incoming", createdAt: 1, state: "read",
      from: withRequestProfile({ id: "sluggo", name: "sluggo", initials: "S", tone: "pink", description: "not shared" },
        { name: "", bio: "paints comics", avatar: null, accent: null }),
      summary: { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "wall", role: "viewer" } },
    }}
    actionable={0} list={() => memorySource([])}
    onOpen={() => {}} act={() => {}} setState={() => {}} dismissAll={() => ({ undo: () => {}, undoMs: 0 })}
  />, host);
  try {
    expect(host.textContent).toContain("paints comics");
    expect(host.textContent).not.toContain("not shared");
  } finally {
    dispose();
  }
});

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
    vi.useFakeTimers();
    const translate = createUiTranslator({
      locale: "fr",
      catalogs: {
        "en-US": [ENGLISH_CATALOG],
        fr: [`
inbox-panel = boîte de réception
inbox-tabs = onglets
inbox-tab-requests = demandes
inbox-empty-shares = aucun partage
inbox-open = ouvrir
`],
      },
    });
    const [loading, setLoading] = createSignal(true);
    const [error, setError] = createSignal<string | undefined>("host error");
    const [translator, setTranslator] = createSignal(translate);
    const onAction = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <UiI18nProvider translate={translator()}>
        <HxInboxPanel
          input={{ requests: [{ id: "one", rev: 2, title: "friend request", kind: "friend-request", safe: true, action: "open" }] }}
          initialTab="requests"
          loading={loading()}
          error={error()}
          onAction={onAction}
        />
      </UiI18nProvider>
    ), host);
    try {
      expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("boîte de réception");
      expect(host.querySelector("nav")?.getAttribute("aria-label")).toBe("onglets");
      expect(host.querySelector('[aria-current="page"]')?.textContent).toBe("demandes");
      vi.advanceTimersByTime(150);
      expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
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
      setTranslator(() => defaultUiTranslator);
      expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("inbox panel");
      expect(host.querySelector('[aria-current="page"]')?.textContent).toBe("shares");
    } finally {
      vi.useRealTimers();
      dispose();
      host.remove();
    }
  });
});
