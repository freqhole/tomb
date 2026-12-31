import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const pwa = fileURLToPath(new URL("../../examples/hello-pwa/", import.meta.url));
const source = `/@fs${fileURLToPath(new URL("../src/", import.meta.url))}`;
const port = process.env.SMOKE_PORT ?? "53627";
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
]);
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", port, "--strictPort", "--bypass-lock"], {
  cwd: pwa,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverOutput = "";
server.stdout.on("data", data => { serverOutput += data; });
server.stderr.on("data", data => { serverOutput += data; });

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw new Error(`vite exited: ${serverOutput}`);
    if (serverOutput.includes(url)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`vite did not start: ${serverOutput}`);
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
  await page.getByRole("button", { name: "create an identity" }).click();
  await page.getByRole("textbox", { name: "display name" }).fill(name);
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.getByRole("button", { name: "create identity", exact: true }).click();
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

async function main() {
  await waitForServer();
  const browser = await chromium.launch({ headless: true });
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
      return;
    }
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
  await main();
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
  }
}
