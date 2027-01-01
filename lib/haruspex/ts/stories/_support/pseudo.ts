import { defaultUiTranslator, type UiTranslator } from "@freqhole/haruspex/i18n";

const accents: Record<string, string> = {
  a: "à", e: "ë", i: "ï", o: "ô", u: "ü",
  A: "À", E: "Ë", I: "Ï", O: "Ô", U: "Ü",
};

export const pseudo: UiTranslator = (key, ...args) => {
  const text = defaultUiTranslator(key, ...args);
  const parameters = Object.values(args[0] ?? {}).map(String).filter(Boolean);
  const segments = text.split(/(\u2068[^\u2069]*\u2069)/u);
  const translated = segments.map((segment, index) => index % 2 || parameters.includes(segment)
    ? segment
    : segment.replace(/[aeiou]/gi, vowel => accents[vowel]));
  const length = segments.reduce((sum, segment, index) => index % 2 || parameters.includes(segment) ? sum : sum + segment.length, 0);
  return `⟦${translated.join("")}${"~".repeat(Math.round(length * 0.3))}⟧`;
};

export const storyTranslator = (locale: unknown): UiTranslator => locale === "pseudo" ? pseudo : defaultUiTranslator;
