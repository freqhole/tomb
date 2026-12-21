// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { InboxAppCard, type InboxAppCardAction, type InboxAppCardProps } from "./app-card.jsx";
import { HxInboxPanel } from "./inbox-panel.jsx";

it("only renders explicitly supplied app actions while a panel's unknown card stays inert", () => {
  const [actions, setActions] = createSignal<readonly InboxAppCardAction[]>();
  const [handler, setHandler] = createSignal<InboxAppCardProps["onAction"]>();
  const onAppAction = vi.fn();
  const onPanelAction = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => (
    <>
      <HxInboxPanel
        input={{ shares: [{ id: "unknown", title: "unknown preview", kind: "unknown-kind", safe: true, action: "open" }] }}
        initialTab="shares"
        onAction={onPanelAction}
      />
      <InboxAppCard
        id="preview"
        app="example app"
        title="item summary"
        translate={key => `localized ${key}`}
        actions={actions()}
        onAction={handler()}
      />
    </>
  ), host);
  try {
    expect(host.querySelector("li")?.textContent).toBe("unknown preview");
    expect(host.querySelector("li button")).toBeNull();
    expect(host.querySelector(".hx-inbox-app-card__badge")?.textContent).toBe("example app");
    setHandler(() => onAppAction);
    expect(host.querySelector("article button")).toBeNull();
    setActions(["accept", "decline", "dismiss"]);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("article button"));
    expect(buttons.map(button => button.textContent)).toEqual(["localized accept", "localized decline", "localized dismiss"]);
    buttons.forEach(button => button.click());
    expect(onAppAction.mock.calls).toEqual([["accept", "preview"], ["decline", "preview"], ["dismiss", "preview"]]);
    expect(onPanelAction).not.toHaveBeenCalled();
    expect(host.querySelector("article h3")?.textContent).toBe("item summary");
    setHandler(undefined);
    expect(host.querySelector("article button")).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});
