import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const world = JSON.parse(readFileSync(
  new URL("../../rust/fixtures/world/world.json", import.meta.url),
  "utf8",
));
const vocabulary = JSON.parse(readFileSync(
  new URL("../../rust/fixtures/world/vocabulary.json", import.meta.url),
  "utf8",
));
const commandNames = Object.keys(vocabulary.commands);
if (commandNames.length === 0 || commandNames.some((name) => !name.startsWith("/"))) {
  throw new Error("scenario vocabulary must contain slash commands");
}

const output = `// generated from rust/fixtures/world/world.json and rust/fixtures/world/vocabulary.json; do not edit.
export const world = ${JSON.stringify(world, null, 2)} as const;
export const personaCommandNames = ${JSON.stringify(commandNames, null, 2)} as const;
`;
const destination = new URL("../src/peer/bootstrap/world/world.generated.ts", import.meta.url);
mkdirSync(new URL("../src/peer/bootstrap/world/", import.meta.url), { recursive: true });
writeFileSync(destination, output);
