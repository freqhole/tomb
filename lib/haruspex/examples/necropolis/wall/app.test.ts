import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("with no wall selected and no own wall only the connect card renders, without the board", async t => {
  const { createServer } = await import("../../../ts/node_modules/vite/dist/node/index.js");
  const { default: solid } = await import("../../../ts/node_modules/vite-plugin-solid/dist/esm/index.mjs" as string) as
    typeof import("../../../ts/node_modules/vite-plugin-solid/dist/types/src/index.js");
  const server = await createServer({
    root: fileURLToPath(new URL("../../../ts/", import.meta.url)), configFile: false, logLevel: "silent",
    plugins: [solid({ ssr: true })],
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  t.after(() => server.close());
  const { renderToString } = await server.ssrLoadModule("solid-js/web") as typeof import("solid-js/web");
  const { WallApp } = await server.ssrLoadModule(fileURLToPath(new URL("./app.tsx", import.meta.url))) as typeof import("./app.tsx");
  const connection = { connect: async () => ({ ok: true }) as const, joinInvite() {}, disconnect() {} };
  const empty = renderToString(() => WallApp({ connection, selection: { failed: false, walls: [], select() {}, retry() {} } }));
  assert.match(empty, /necro-app__connect/);
  assert.doesNotMatch(empty, /necro-wall__canvas/);
  assert.match(renderToString(() => WallApp({})), /necro-wall__canvas/);
});
