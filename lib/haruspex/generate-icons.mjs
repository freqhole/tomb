import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const art = (name) => join(root, "assets", `haruspex-icon-${name}.png`);
const image = (source, size, extra = [], format = "png:-") => execFileSync("magick", [
  source, "-resize", `${size}x${size}`, ...extra, "-strip", "-colors", "128",
  "-define", "png:compression-level=9", format,
], { maxBuffer: 8 * 1024 * 1024 });

function webIcons(source, directory, maskColor) {
  const dir = join(root, directory);
  mkdirSync(dir, { recursive: true });
  for (const size of [16, 32, 48, 180]) {
    const name = size === 180 ? "apple-touch-icon.png" : `favicon-${size}.png`;
    writeFileSync(join(dir, name), image(source, size));
  }
  execFileSync("magick", [
    source, "-strip", "-colors", "128", "-define", "icon:auto-resize=48,32,16",
    join(dir, "favicon.ico"),
  ]);
  if (maskColor) {
    for (const size of [192, 512]) {
      writeFileSync(join(dir, `icon-${size}.png`), image(source, size));
    }
    // keep the square inside the maskable icon's 80% safe circle.
    writeFileSync(join(dir, "icon-maskable-512.png"), image(source, 288, [
      "-background", maskColor, "-gravity", "center", "-extent", "512x512",
    ]));
  }
}

function tauriIcons(source, directory) {
  const dir = join(root, directory);
  mkdirSync(dir, { recursive: true });
  const temp = mkdtempSync(join(tmpdir(), "haruspex-icon-"));
  try {
    const rounded = join(temp, "desktop.png");
    execFileSync("magick", [
      source, "-resize", "824x824", "-alpha", "set",
      "(", "-size", "824x824", "xc:none", "-fill", "white",
      "-draw", "roundrectangle 0,0 823,823 181,181", ")",
      "-compose", "DstIn", "-composite", "-compose", "Over", "-background", "none",
      "-gravity", "center", "-extent", "1024x1024", `PNG32:${rounded}`,
    ]);
    execFileSync("cargo", ["tauri", "icon", rounded, "--output", temp], { stdio: "inherit" });
    for (const size of [32, 128, 256]) {
      const name = size === 256 ? "128x128@2x.png" : `${size}x${size}.png`;
      writeFileSync(join(dir, `${size}x${size}.png`), image(join(temp, name), size, [], "PNG32:-"));
    }
    execFileSync("magick", [
      rounded, "-strip", "-colors", "128", "-define", "icon:auto-resize=256,128,64,48,32,16",
      join(dir, "icon.ico"),
    ]);
    copyFileSync(join(temp, "icon.icns"), join(dir, "icon.icns"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

webIcons(art("magenta-mitre"), "ts/www/public", "#a00078");
webIcons(art("mitre-green"), "examples/hello-pwa/public", "#09db2a");
webIcons(art("magenta-mitre"), "examples/hello-tauri/public");
webIcons(art("mitre-amber"), "examples/necropolis/web/public");
tauriIcons(art("magenta-mitre"), "examples/hello-tauri/src-tauri/icons");
tauriIcons(art("mitre-amber"), "examples/necropolis/shell/src-tauri/icons");
