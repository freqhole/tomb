# ICONS-2 progress

| card | status | last update |
| --- | --- | --- |
| ICONS-2 | done; dock launch unverified | 2026-12-26 15:59 -05:00 |

## assumptions
- preserve each application's current color and full-bleed mobile and maskable art.

## reuse
- reuse the existing ImageMagick resize/quantization and Tauri generator in `lib/haruspex/generate-icons.mjs`.
- reuse the examples Makefile's exported `RUST_LOG ?=` default, preserving environment overrides.

## decisions needed
- none.

## decisions taken
- use an 824 px rounded rectangle with 181 px corners on a transparent 1024 px desktop canvas.
- keep web icons unchanged: inspection of the rounded 16 px and 32 px versions showed that the inset makes their already-detailed artwork smaller.
- preserve the existing maskable icons, including their colored full-bleed background and padded safe-area artwork.
- Tauri's default generator runs in a temporary directory; only desktop outputs are copied out, so its temporary mobile output is not distributed.
- use Tauri's `.icns` encoder instead of the previous hand-built container: macOS decoded the latter's small icons incorrectly.

## hard problems
- the old hand-built `.icns` decoded with corrupted 16 px and 32 px images on macOS despite unpacking successfully. using Tauri's encoder fixes those images and includes a 1024 px representation.

## files touched
- `docs/progress/ICONS-2.md`
- `lib/haruspex/generate-icons.mjs`
- `lib/haruspex/examples/Makefile`
- regenerated `lib/haruspex/examples/hello-tauri/src-tauri/icons/` and `lib/haruspex/examples/necropolis/shell/src-tauri/icons/` (`32x32.png`, `128x128.png`, `256x256.png`, `icon.icns`, `icon.ico`).

## verification
- generator syntax and regeneration pass; no generated mobile assets are installed.
- both desktop PNGs have transparent margins and rounded corners, and a 206 x 206 px art boundary on a 256 px canvas.
- both `.icns` files unpack with `iconutil`; visually checked the 16 px and 32 px renditions. both `.ico` files decode at 16, 32, 48, 64, 128 and 256 px.
- desktop PNGs are 32, 128 and 256 px; `.icns` contains 16 through 1024 px.
- the ten desktop outputs total 4,406,014 bytes, up 3,419,523 bytes from 986,491 bytes. all 36 generated icons total 4,892,991 bytes.
- all web output checksums matched after regeneration; PWA and maskable images remain unchanged.
- hello-tauri `cargo check` passes; Makefile dry runs show `info` by default and honor an environment override.
- the icon generator grew from 67 to 69 lines; the Makefile logging change is one line added and one removed. the previous custom `.icns` builder was removed and no new function was added.
- a dock launch was not performed. packaged macOS icon sources are each app's `icons/icon.icns`; the configured PNG is `icons/256x256.png`.

## follow-up: hello icon colors
- done: use the existing magenta source for hello-tauri and green source for hello-pwa.
- reuse the existing rounded desktop and maskable icon generators; update the PWA cache version so installed copies receive the changed images.
- preserve the existing PWA theme colors; this follow-up changes icons, not the application theme.
- files: `lib/haruspex/generate-icons.mjs`, `lib/haruspex/examples/hello-pwa/public/sw.js`, generated icons in `lib/haruspex/examples/hello-pwa/public/`, `lib/haruspex/examples/hello-tauri/public/`, and `lib/haruspex/examples/hello-tauri/src-tauri/icons/`.
- regenerated the icons and visually checked the desktop and PWA images; the macOS icon unpacks successfully.
- hello-pwa production build and hello-tauri `cargo check` pass. no app or dock launch was performed.
