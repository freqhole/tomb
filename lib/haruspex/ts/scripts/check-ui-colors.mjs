import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function check(directory) {
  let errors = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) errors += await check(path);
    else if (/\.(css|tsx?)$/.test(entry.name) && entry.name !== "theme.css") {
      const lines = (await readFile(path, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (/#(?:[0-9a-f]{3,8})\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(line)) {
          console.error(`${path}:${index + 1}: color literal`);
          errors++;
        }
      });
    }
  }
  return errors;
}

if (await check("src/solid/ui")) process.exitCode = 1;
else console.log("no color literals outside theme.css");
