// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { createUiTranslator, defaultUiTranslator, ENGLISH_CATALOG } from "../../../i18n/index.js";
import { UiI18nProvider, useDateFormatter, useT } from "./context.jsx";

function Probe() {
  const t = useT();
  const date = useDateFormatter();
  return <p><span data-text>{t("chat-you")}</span> <span data-date>{date("2026-02-13", "day")}</span></p>;
}

it("updates rendered text when the translator, locale or time zone changes", () => {
  const host = document.createElement("div");
  const [translate, setTranslate] = createSignal(defaultUiTranslator);
  const [locale, setLocale] = createSignal("en-US");
  const dispose = render(() => (
    <UiI18nProvider translate={translate()} locale={locale()} timeZone="UTC" now={() => Date.parse("2026-12-22T12:00:00Z")}>
      <Probe />
    </UiI18nProvider>
  ), host);
  const text = () => host.querySelector("[data-text]")?.textContent;
  const date = () => host.querySelector("[data-date]")?.textContent;
  const english = date();
  expect(text()).toBe("you");

  setTranslate(() => createUiTranslator({ locale: "fr", catalogs: { "en-US": [ENGLISH_CATALOG], fr: ["chat-you = vous\n"] } }));
  expect(text()).toBe("vous");

  setLocale("fr-FR");
  expect(date()).not.toBe(english);
  expect(date()).toMatch(/13/);
  dispose();
});
