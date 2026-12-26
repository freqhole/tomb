import { globSync, readFileSync } from "node:fs";

/** `needs: peer.<name>` in a comment, and `"peer.<name>"` inside a `needs: [ ... ]` list. */
const COMMENT_NEEDS = /\bneeds:\s*peer\.([A-Za-z]\w*)\b/g;
const LIST_NEEDS = /\bneeds:\s*\[([^\]]*)\]/g;
const LIST_ITEM = /["'`]peer\.([A-Za-z]\w*)["'`]/g;

/** every peer capability named by an annotation under src and stories, with the files that name it. */
export function collectNeeds(cwd = process.cwd()) {
  const needs = new Map();
  for (const file of globSync(["src/**/*", "stories/**/*"], { cwd }).sort()) {
    if (!/\.(?:[cm]?[jt]sx?|mdx?)$/.test(file)) continue;
    const text = readFileSync(`${cwd}/${file}`, "utf8");
    const names = [...text.matchAll(COMMENT_NEEDS)].map((match) => match[1]);
    for (const [, list] of text.matchAll(LIST_NEEDS)) {
      names.push(...[...list.matchAll(LIST_ITEM)].map((match) => match[1]));
    }
    for (const name of names) {
      const files = needs.get(name) ?? new Set();
      files.add(file);
      needs.set(name, files);
    }
  }
  return needs;
}
