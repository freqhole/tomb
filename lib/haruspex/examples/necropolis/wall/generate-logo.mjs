import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";

const require = createRequire(new URL("../../../ts/package.json", import.meta.url));
const png = createRequire(require.resolve("qrcode"))("pngjs").PNG;
const image = png.sync.read(readFileSync(new URL("../../../assets/haruspex-icon-magenta-mitre.png", import.meta.url)));
const grayscale = png.sync.read(readFileSync(new URL("../../../assets/haruspex-icon-mitre-grayscale.png", import.meta.url)));
const size = 64;
const rows = Array.from({ length: size }, (_, y) =>
  Array.from({ length: size }, (_, x) => {
    const sx = Math.floor((x + 0.5) * image.width / size);
    const sy = Math.floor((y + 0.5) * image.height / size);
    const i = (sy * image.width + sx) * 4;
    return Array.from(image.data.subarray(i, i + 3), channel =>
      Math.round(channel * image.data[i + 3] / 255).toString(16).padStart(2, "0")).join("");
  }).join(""));

writeFileSync(new URL("./logo.json", import.meta.url), `${JSON.stringify(rows)}\n`);

const lumaRows = Array.from({ length: size }, (_, y) =>
  Array.from({ length: size }, (_, x) => {
    const sx = Math.floor((x + 0.5) * grayscale.width / size);
    const sy = Math.floor((y + 0.5) * grayscale.height / size);
    const i = (sy * grayscale.width + sx) * 4;
    return grayscale.data[i].toString(16).padStart(2, "0");
  }).join(""));

writeFileSync(new URL("./luma.json", import.meta.url), `${JSON.stringify(lumaRows)}\n`);
