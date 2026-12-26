# ICONS-1 progress

| card | status | last update |
| --- | --- | --- |
| ICONS-1 | implemented; window launch unverified | 2026-12-26 15:08 -05:00 |

## assumptions
- source art is read-only; generated assets are derived locally.
- ImageMagick and the installed Tauri icon generator are available.

## reuse
- reuse ImageMagick and `cargo tauri icon`; no new dependency.
- reuse Vite public directories, existing manifest files, and offline caches.
- the website header and Storybook manager have no existing logo to replace.

## decisions taken
- use each app's assigned color for its icons, including padded maskable icons.
- update the two offline cache lists so removing the placeholders cannot break installation.
- reuse the website's magenta favicon for Storybook through its existing static directory mechanism.
- run `node lib/haruspex/generate-icons.mjs` to regenerate the derived assets.
- the maskable square is 288 px within a 512 px canvas, fitting its 80% safe circle.

## decisions needed
- none.

## hard problems
- none.

## files touched
- `docs/progress/ICONS-1.md`
- `lib/haruspex/generate-icons.mjs`
- `lib/haruspex/examples/hello-pwa/index.html`, `public/manifest.webmanifest`, `public/sw.js`, `public/icon.svg` (removed)
- `lib/haruspex/examples/hello-tauri/index.html`, `src-tauri/tauri.conf.json`
- `lib/haruspex/examples/necropolis/web/index.html`, `shell/src-tauri/tauri.conf.json`
- `lib/haruspex/ts/www/index.html`, `www/vite.config.ts`, `www/public/manifest.webmanifest`, `www/public/icon.svg` (removed)
- `lib/haruspex/ts/.storybook/main.ts`, `.storybook/manager-head.html`, `.storybook/preview-head.html`
- generated in each of `lib/haruspex/examples/hello-pwa/public/`, `lib/haruspex/examples/hello-tauri/public/`, `lib/haruspex/examples/necropolis/web/public/`, and `lib/haruspex/ts/www/public/`: `apple-touch-icon.png`, `favicon-16.png`, `favicon-32.png`, `favicon-48.png`, `favicon.ico`.
- additionally generated in `lib/haruspex/examples/hello-pwa/public/` and `lib/haruspex/ts/www/public/`: `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`.
- generated in both `lib/haruspex/examples/hello-tauri/src-tauri/icons/` and `lib/haruspex/examples/necropolis/shell/src-tauri/icons/`: `32x32.png`, `128x128.png`, `256x256.png`, `icon.icns`, `icon.ico`.

## verification
- hello-pwa, hello-tauri, necropolis web, website and Storybook production builds pass; TypeScript typecheck passes.
- built heads and manifests reference the intended generated files; both offline cache lists contain the new icons.
- both maskable icons have safe-area padding; Tauri paths exist and their PNGs are RGBA; both `.icns` files unpack and both `.ico` files decode.
- Tauri `cargo check` waited on the shared build lock and was stopped; no desktop window was launched.
- 36 generated files plus the generator total 1,476,390 bytes; tracked source and new script/head text add 111 lines and remove 21 (excluding this progress file). the extra lines are the generator and explicit icon links.
- all color variants would benefit from a simpler mark at 16 px and 32 px; details are difficult to recognize at those sizes.
- no existing website header logo or Storybook brand image needed replacement; hello-cli remains unchanged.

## follow-up: Storybook sidebar branding
- update `lib/haruspex/ts/.storybook/manager.ts` to use the magenta icon and display `haruspex storybook`.
- reuse the existing Storybook static icon; no additional asset or dependency.
- Storybook production build, scoped manager typecheck and lint pass; browser verified the visible label and loaded icon.
- full typecheck currently fails in `src/solid/ui/chat/thread/message-row.tsx`: `readerNames` is not defined.
- the already-running Storybook dev server needs a restart to pick up manager configuration changes.
