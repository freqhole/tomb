// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { UiI18nProvider } from "../i18n/context.jsx";
import { AppDetail, type AppDetailActions } from "./app-detail.jsx";
import type { AppView } from "./app-directory.js";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function mount(app: AppView, actions: AppDetailActions) {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
      <AppDetail app={app} actions={actions} username="nancy" selfId="nancy" onBack={() => {}} />
    </UiI18nProvider>
  ), host);
  cleanup = () => { dispose(); host.remove(); };
  return host;
}

const button = (host: HTMLElement, label: string) =>
  Array.from(host.querySelectorAll("button")).find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);

it("sends an access request for an app you cannot get into", () => {
  const onKnock = vi.fn();
  const host = mount({ id: "playlistz", name: "playlistz", access: "none" }, { onKnock });
  const message = host.querySelector("textarea")!;
  message.value = "sluggo said to ask";
  message.dispatchEvent(new Event("input", { bubbles: true }));
  host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(onKnock).toHaveBeenCalledWith("playlistz", { username: "nancy", message: "sluggo said to ask" });
});

it("lets an admin decide pending requests and hides admin sections from members", () => {
  const onKnockDecision = vi.fn();
  const knock = { id: "k1", person: { id: "agnes", name: "agnes", initials: "A", tone: "pink" as const, description: "" }, message: "hi" };
  const host = mount({ id: "freqhole", name: "freqhole", access: "admin", knocks: [knock], members: [] }, { onKnockDecision });
  button(host, "apps-knock-decline")!.click();
  expect(onKnockDecision).toHaveBeenCalledWith("freqhole", "k1", "decline");
  cleanup?.();
  const member = mount({ id: "skein", name: "skein", access: "member", knocks: [knock] }, { onKnockDecision });
  expect(button(member, "apps-knock-approve")).toBeUndefined();
});
