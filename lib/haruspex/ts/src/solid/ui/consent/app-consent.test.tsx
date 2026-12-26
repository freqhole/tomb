// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectedAppView } from "../../../panel/view-models/consent.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { AppConsent, ConnectedApps } from "./app-consent.jsx";

const icon = `data:image/png;base64,${"A".repeat(87_382)}==`;
const apps: ConnectedAppView[] = [
  { id: "player", app: "record player", read: ["profile", "friends"], write: [], expires: "never", icon, description: "x".repeat(200) },
  { id: "notes", app: "notes", read: [], write: ["notes"], expires: "never", icon: `data:image/png;base64,${"A".repeat(87_383)}=` },
];

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

it("shows the app's reason as labeled plain text, not a quotation", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AppConsent request={{
    id: "player", app: "record player", reason: "show your records", read: [], write: [], expires: "never", status: "pending",
  }} onDecision={vi.fn()} />, host);
  cleanup = () => { dispose(); host.remove(); };
  expect(host.querySelector("blockquote")).toBeNull();
  expect(Array.from(host.querySelectorAll("p")).some(p => p.textContent === "record player: show your records")).toBe(true);
});

it("shows icons with a letter fallback, one clamped line and grant chips; revoke lives on the app screen", () => {
  const onRevoke = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
      <ConnectedApps apps={apps} onRevoke={onRevoke} />
    </UiI18nProvider>
  ), host);
  cleanup = () => { dispose(); host.remove(); };
  const rows = host.querySelectorAll('[role="listitem"]');
  expect(rows[0]!.querySelector("img")?.getAttribute("src")).toBe(icon);
  expect(rows[1]!.querySelector("img")).toBeNull();
  expect(rows[1]!.querySelector(".hx-person__avatar")?.getAttribute("data-glyph")).toBe("N");
  const trigger = rows[0]!.querySelector<HTMLButtonElement>("[data-row-trigger]")!;
  expect(Array.from(rows[0]!.querySelector(".hx-consent-app__detail")!.textContent!)).toHaveLength(140);
  expect(Array.from(rows[0]!.querySelectorAll('[data-hxp="badge"]')).map(chip => chip.textContent)).toEqual(["consent-reads-chip:profile, friends"]);
  expect(rows[1]!.querySelector('[data-hxp="badge"]')?.textContent).toBe("consent-changes-chip:notes");
  expect(host.querySelector('[aria-label="consent-revoke-app:record player"]')).toBeNull();

  trigger.click();
  host.querySelector<HTMLButtonElement>('[aria-label="consent-revoke-app:record player"]')!.click();
  expect(onRevoke).toHaveBeenCalledExactlyOnceWith("player");
  expect(host.querySelector('[role="list"]')).not.toBeNull();
});
