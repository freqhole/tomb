import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";
import { bridgeReady, irohRelay, spawnJson } from "./local-iroh-relay.mjs";

const pwa = fileURLToPath(new URL("../../examples/hello-pwa/", import.meta.url));
const source = `/@fs${fileURLToPath(new URL("../src/", import.meta.url))}`;
const port = Number(process.env.SMOKE_PORT ?? 53627);
const url = `http://127.0.0.1:${port}/`;
const castManifest = process.argv[2];
const names = castManifest ? ["pwa one", "pwa two"] : ["nancy", "sluggo"];
const unexpected = [];
const persistenceRefusals = new Set(names);
const storageRefusalCode = "peer.bootstrap.web.storage-persistence-refused";
let phase = "setup";
const allowedCodes = new Map([
  // direct friend requests retry while awaiting the signed outcome; acceptance and both delivered chats are required.
  ["friend request:nancy:peer.chat.outbox.delivery:retry", 1],
  // cast-mode friend requests to rust bots retry the same way; the friend rows and sealed command replies are required.
  ["cast friendships:pwa one:peer.chat.outbox.delivery:retry", 1],
  ["cast friendships:pwa two:peer.chat.outbox.delivery:retry", 1],
]);
// cast mode: the cast's Rust bots must use the same relay, so only set SMOKE_IROH_RELAY if they do.
const relay = await irohRelay();
let server;

async function firstRun(page, name) {
  await page.getByRole("button", { name: "create an identity" }).click();
  await page.getByRole("textbox", { name: "display name" }).fill(name);
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.getByRole("button", { name: "create identity", exact: true }).click();
}

async function setup(page, name) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.storage, "persist", { value: async () => false });
  });
  page.on("console", message => {
    if (castManifest && /rate.limit|throttl/i.test(message.text())) {
      console.error(`${phase}: ${name}: ${message.text()}`);
    }
    if (message.type() !== "warning" && message.type() !== "error") return;
    for (const match of message.text().matchAll(/\[hx ([^\]]+)\]/g)) {
      const status = message.text().match(/"status":"(accepted|retry|fail|cancelled)"/)?.[1];
      if (message.type() === "warning" && phase === "setup" && match[1] === storageRefusalCode
          && persistenceRefusals.delete(name)) continue;
      const key = `${phase}:${name}:${match[1]}:${status ?? ""}`;
      const remaining = message.type() === "warning" ? allowedCodes.get(key) ?? 0 : 0;
      if (remaining > 0) allowedCodes.set(key, remaining - 1);
      else unexpected.push(`${phase}: ${name}: ${match[1]}${status ? ` (${status})` : ""}`);
    }
  });
  await page.goto(url);
  await firstRun(page, name);
  await page.getByRole("button", { name: "add people", exact: true }).waitFor();
  await page.locator('.hx-workspace__controls [data-presence="online"]').waitFor();
}

async function send(page, text) {
  const input = page.getByRole("textbox", { name: "message", exact: true });
  await input.fill(text);
  await input.press("Enter");
  const row = page.locator("[data-message-id]").filter({ hasText: text });
  await row.waitFor();
  await row.locator('[data-status="delivered"]').waitFor({ timeout: 90000 });
}

async function requestFriend(page, key, introduction) {
  await page.getByRole("button", { name: "add people", exact: true }).click();
  await page.getByRole("menuitem", { name: "add a friend" }).click();
  await page.getByRole("textbox", { name: /their id/i }).fill(key);
  await page.getByRole("textbox", { name: "introduction" }).fill(introduction);
  await page.getByRole("button", { name: "send request", exact: true }).click();
}

async function seedOldThread(page, self, friend) {
  await page.evaluate(async ({ source, self, friend }) => {
    const [{ createIndexedDbSocialStore }, { peerCoreSnapshot }, { putThread }] = await Promise.all([
      import(`${source}social/store/idb.ts`),
      import(`${source}peer/core/ids.ts`),
      import(`${source}peer/core/chat/records.ts`),
    ]);
    const store = createIndexedDbSocialStore(`hello-pwa-social-v1-${self}`, peerCoreSnapshot(self));
    const tx = await store.begin();
    await putThread(tx, { threadId: "chat-thread:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", members: [self, friend], createdAt: 1 });
    await tx.commit();
  }, { source, self, friend });
}

async function steerCast(first, second) {
  const { cast, apps } = JSON.parse(await readFile(castManifest, "utf8"));
  const { people } = JSON.parse(await readFile(new URL("../../rust/fixtures/world/world.json", import.meta.url), "utf8"));
  const castNames = cast.map(({ name }) => name).sort();
  assert.deepEqual(castNames, Object.keys(people).sort());
  assert.ok(castNames.length >= 16, "expected the eight named bots and at least eight extras");
  assert.equal(new Set([...cast, apps.necropolis].map(({ node }) => node)).size, cast.length + 1);
  console.log(`${cast.length} Rust bots, 1 wall peer, and 2 hello PWA peers started`);

  phase = "cast friendships";
  await Promise.all([[first, "nancy"], [second, "butch"]].map(async ([page, name]) => {
    await requestFriend(page, cast.find(bot => bot.name === name).link, "hello from the PWA");
    await page.locator(".hx-people-row--friend").filter({ hasText: name })
      .locator("[data-row-trigger]").click({ timeout: 90000 });
  }));
  console.log("2 PWA-to-Rust friendships passed");

  phase = "cast sealed commands";
  await Promise.all([send(first, "/who"), send(second, "/state")]);
  const roster = first.locator(".hx-chat-messages__text").filter({ hasText: "cast:" });
  await roster.waitFor({ timeout: 90000 });
  assert.deepEqual([...((await roster.textContent()) ?? "").matchAll(/([a-z][a-z0-9-]*) \(mode /g)]
    .map(([, name]) => name).sort(), castNames);
  await second.locator(".hx-chat-messages__text").filter({ hasText: "state: mode noreply" }).waitFor({ timeout: 90000 });
  console.log(`Nancy reports ${cast.length} bots over sealed chat; Butch answers /state`);

  phase = "cast director";
  await send(first, "/cast yard-01 state");
  await first.locator(".hx-chat-messages__text").filter({ hasText: "yard-01 says:" })
    .filter({ hasText: "state: mode noreply" }).waitFor({ timeout: 90000 });
  console.log("PWA → Nancy → yard-01 and back passed");
}

// the desktop web uis on a fresh Rust peer through the dev bridge, without a Tauri shell, in Chromium and in
// WebKit (the engine of the macOS shell, where an empty dialog once showed).
const necropolisCli = fileURLToPath(new URL("../../../../target/debug/necropolis", import.meta.url));
const tauriShell = fileURLToPath(new URL("../../examples/hello-tauri/src/shell.ts", import.meta.url));
const desktopApps = [
  ["hello tauri", "../../examples/hello-tauri/", [{
    name: "hello-tauri-bridge-shell",
    enforce: "pre",
    // the shell's Tauri ipc is replaced by the http bridge channel and Tauri's own mocks.
    load: id => id.split("?")[0] === tauriShell ? `
      import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
      import { createHttpChannel } from "${source}testing/peer/bridge-channel.ts";
      mockWindows("main");
      mockIPC(command => command === "plugin:window|is_focused" || null, { shouldMockEvents: true });
      const query = new URLSearchParams(location.search);
      export const channel = createHttpChannel(query.get("bridge"), query.get("token"));
      export const shellErrors = new EventTarget();` : undefined,
  }], async page => {
    await page.getByRole("button", { name: "add people", exact: true }).click();
    await page.getByRole("menuitem", { name: "add a friend" }).click();
    return page.getByRole("textbox", { name: /their id/i });
  }],
  ["necropolis", "../../examples/necropolis/web/", [], async page => {
    await page.getByRole("button", { name: "share", exact: true }).click();
    await page.getByRole("dialog").getByRole("button").first().click({ trial: true });
    await page.keyboard.press("Escape");
    await page.locator('[data-tour="panel-trigger"]').click();
    await page.getByRole("button", { name: "expand social panel", exact: true }).click();
    return page.getByRole("dialog", { name: "social workspace" }).getByRole("button", { name: "add people", exact: true });
  }],
];

async function desktopUi() {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch({ headless: true });
    try {
      for (const [app, root, plugins, openDialog] of desktopApps) {
        const bridge = spawnJson(necropolisCli, ["--serve-bridge", "0", "--token", randomUUID()], relay.env);
        const vite = await createServer({
          root: fileURLToPath(new URL(root, import.meta.url)), plugins,
          server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null },
        });
        const page = await browser.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        try {
          const endpoint = await bridge.ready;
          await bridgeReady(endpoint.bridge, endpoint.token);
          await vite.listen();
          await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/?${new URLSearchParams(endpoint)}`);
          await firstRun(page, "rollo");
          // a trial click checks the content is visible, stable and not covered, without acting.
          await (await openDialog(page)).click({ trial: true });
          assert.deepEqual(errors, [], "uncaught page errors");
          console.log(`${app} first run and dialog in ${engine.name()} passed`);
        } catch (error) {
          throw new Error(`${app} in ${engine.name()}: ${error.message}\nscreen:\n${await page.locator("body").ariaSnapshot()}`, { cause: error });
        } finally {
          await page.close();
          await vite.close();
          bridge.child.kill("SIGINT");
          await bridge.closed;
        }
      }
    } finally {
      await browser.close();
    }
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true, args: relay.args });
  try {
    const contexts = await Promise.all(names.map(() => browser.newContext({
      viewport: { width: 1280, height: 768 },
    })));
    const [nancy, sluggo] = await Promise.all(contexts.map(context => context.newPage()));
    nancy.setDefaultTimeout(30000);
    sluggo.setDefaultTimeout(30000);
    await Promise.all([setup(nancy, names[0]), setup(sluggo, names[1])]);
    if (castManifest) {
      await steerCast(nancy, sluggo);
    } else {
      await nancy.getByRole("button", { name: "profile", exact: true }).click();
      const nancyKey = await nancy.locator(".hx-peer-key code").getAttribute("title");
      assert.ok(nancyKey, "profile peer id is missing");
      phase = "returning identity";
      await nancy.reload();
      await nancy.getByRole("button", { name: "add people", exact: true }).waitFor();
      await nancy.locator('.hx-workspace__controls [data-presence="online"]').waitFor();
      await nancy.getByRole("button", { name: "profile", exact: true }).click();
      assert.equal(await nancy.locator(".hx-peer-key code").getAttribute("title"), nancyKey);
      assert.equal(await nancy.getByRole("button", { name: "create an identity", exact: true }).count(), 0);
      await nancy.getByRole("button", { name: "settings", exact: true }).first().click();
      await sluggo.getByRole("button", { name: "profile", exact: true }).click();
      const key = await sluggo.locator(".hx-peer-key code").getAttribute("title");
      assert.ok(key, "profile peer id is missing");
      await seedOldThread(nancy, nancyKey, key);
      phase = "friend request";
      await requestFriend(nancy, key, "hello from nancy");
      await sluggo.getByRole("button", { name: "notifications", exact: true }).first().click();
      await sluggo.getByRole("button", { name: "accept", exact: true }).click({ timeout: 90000 });
      await sluggo.getByRole("button", { name: "settings", exact: true }).first().click();
      await nancy.locator(".hx-people-row--friend").filter({ hasText: "sluggo" }).locator("[data-row-trigger]").click({ timeout: 90000 });
      await sluggo.locator(".hx-people-row--friend").filter({ hasText: "nancy" }).locator("[data-row-trigger]").click({ timeout: 90000 });
      phase = "chat";
      await send(nancy, "hello from nancy");
      await sluggo.locator(".hx-chat-messages__text").filter({ hasText: "hello from nancy" }).waitFor({ timeout: 90000 });
      await send(sluggo, "hello from sluggo");
      await nancy.locator(".hx-chat-messages__text").filter({ hasText: "hello from sluggo" }).waitFor({ timeout: 90000 });
      for (const viewport of [{ width: 1280, height: 768 }, { width: 420, height: 800 }]) {
        await nancy.setViewportSize(viewport);
        await nancy.waitForFunction(height => {
          const composer = document.querySelector(".hx-chat-composer");
          return composer && Math.abs(composer.getBoundingClientRect().bottom - height) <= 1;
        }, viewport.height);
        const bottom = await nancy.locator(".hx-chat-composer").evaluate(element => element.getBoundingClientRect().bottom);
        assert.ok(Math.abs(bottom - viewport.height) <= 1, `composer bottom ${bottom} != ${viewport.height}`);
      }
    }
  } catch (error) {
    if (unexpected.length) console.error("unexpected coded console warnings or errors:", unexpected);
    throw error;
  } finally {
    await browser.close();
  }
  assert.deepEqual(unexpected, [], "unexpected coded console warnings or errors");
  assert.equal(persistenceRefusals.size, 0, "expected a storage persistence refusal for each browser context");
  console.log("example smoke passed");
}

try {
  if (process.env.SMOKE_DESKTOP === "1") {
    await desktopUi();
  } else {
    server = await createServer({ root: pwa, server: { host: "127.0.0.1", port, strictPort: true }, plugins: relay.plugins });
    await server.listen();
    await main();
  }
} finally {
  await server?.close();
  await relay.close();
}
