import { readFileSync, writeFileSync } from "node:fs";
import { parseCatalog, messageParameters } from "../src/i18n/catalog.ts";

const locale = "en-US";
const source = readFileSync(
  new URL(`../../rust/i18n/${locale}/haruspex.ftl`, import.meta.url),
  "utf8",
);
const parameters = {};
for (const message of parseCatalog(source)) {
  if (message.value) parameters[message.id.name] = messageParameters(message.value);
  for (const attribute of message.attributes) {
    parameters[`${message.id.name}.${attribute.id.name}`] = messageParameters(attribute.value);
  }
}
const keys = Object.keys(parameters).sort();
const types = keys
  .map((key) => {
    const names = parameters[key];
    const type = names.length
      ? `{ ${names.map((name) => `${JSON.stringify(name)}: string | number`).join("; ")} }`
      : "Record<never, never>";
    return `  ${JSON.stringify(key)}: ${type};`;
  })
  .join("\n");
const output = `// generated from rust/i18n/en-US/haruspex.ftl; do not edit.
export const DEFAULT_LOCALE = ${JSON.stringify(locale)};
export const ENGLISH_CATALOG: string = ${JSON.stringify(source)};
export interface MessageParameters {
${types}
}
export type MessageKey = keyof MessageParameters;
export const MESSAGE_KEYS: MessageKey[] = ${JSON.stringify(keys)};
`;
writeFileSync(new URL("../src/i18n/generated.ts", import.meta.url), output);
