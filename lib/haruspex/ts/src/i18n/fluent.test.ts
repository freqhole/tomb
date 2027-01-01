import { expect, it } from "vitest";
import { createUiTranslator, defaultUiTranslator } from "./fluent.js";
import { DEFAULT_LOCALE, ENGLISH_CATALOG } from "./generated.js";
import { parseCatalog, messageParameters } from "./catalog.js";

it("uses instance-specific catalogs and explicit English fallback without changing defaults", () => {
  const translate = createUiTranslator({
    locale: "fr",
    catalogs: {
      fr: ["auth-sign-in = connexion", "auth-sign-in = se connecter"],
      [DEFAULT_LOCALE]: [ENGLISH_CATALOG],
    },
  });
  expect(translate("auth-sign-in")).toBe("se connecter");
  expect(translate("auth-username")).toBe("username");
  expect(defaultUiTranslator("auth-sign-in")).toBe("sign in");
});

it("formats shared interpolation and plural messages while preserving bidi isolation", () => {
  expect(defaultUiTranslator("group-manage", { name: "team" })).toBe("manage \u2068team\u2069");
  expect(defaultUiTranslator("group-member-count", { count: 1 })).toBe("\u20681\u2069 member");
  expect(defaultUiTranslator("group-member-count", { count: 2 })).toBe("\u20682\u2069 members");
});

it("rejects malformed and duplicate messages, missing resources and formatting errors", () => {
  for (const source of ["auth-sign-in = {", "auth-sign-in = first\nauth-sign-in = second"]) {
    expect(() =>
      createUiTranslator({
        locale: DEFAULT_LOCALE,
        catalogs: { [DEFAULT_LOCALE]: [source] },
      }),
    ).toThrow();
  }
  expect(() => createUiTranslator({ locale: DEFAULT_LOCALE, catalogs: {} })).toThrow();
  expect(() => Reflect.apply(defaultUiTranslator, null, ["group-manage", {}])).toThrow();
  expect(() => Reflect.apply(defaultUiTranslator, null, ["unknown-message"])).toThrow();
  const broken = createUiTranslator({
    locale: DEFAULT_LOCALE,
    catalogs: { [DEFAULT_LOCALE]: ["auth-sign-in = { missing-reference }"] },
  });
  expect(() => broken("auth-sign-in")).toThrow();
});

it("extracts nested variables and fails rather than generating incomplete reference argument types", () => {
  const [message] = parseCatalog("count = { $count ->\n [one] { $name }\n *[other] { $count }\n}");
  expect(messageParameters(message.value!)).toEqual(["count", "name"]);
  const [reference] = parseCatalog("count = { other-message }");
  expect(() => messageParameters(reference.value!)).toThrow("message references");
});

function _typecheckInvalidCalls(): void {
  // @ts-expect-error unknown keys are rejected.
  defaultUiTranslator("unknown-message");
  // @ts-expect-error interpolated messages require their generated arguments.
  defaultUiTranslator("group-manage");
  // @ts-expect-error argument names come from the shared catalog.
  defaultUiTranslator("group-manage", { username: "team" });
  // @ts-expect-error messages without arguments do not accept arbitrary parameters.
  defaultUiTranslator("auth-sign-in", { username: "team" });
}
