import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const pwa = fileURLToPath(new URL("../../examples/hello-pwa/", import.meta.url));
const source = `/@fs${fileURLToPath(new URL("../src/", import.meta.url))}`;
const manifest = fileURLToPath(new URL("../../rust/Cargo.toml", import.meta.url));
const data = `./.cross-runtime-smoke-${randomUUID()}`;
const children = [];
let browser;
let vite;

function start(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    lines.on("line", line => {
      if (line.startsWith("{")) resolve(line);
    });
    child.once("error", reject);
    child.once("close", code => reject(new Error(`${command} exited before readiness (${code})`)));
  });
  children.push({ child, closed });
  return ready;
}

async function within(phase, work, ms = 90_000) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: timer.signal }).then(() => { throw new Error("timed out"); }),
    ]);
  } catch (error) {
    throw new Error(`${phase}: ${error.message}`, { cause: error });
  } finally {
    timer.abort();
  }
}

async function blankPage(url) {
  const page = await browser.newPage();
  page.on("console", message => {
    if (message.type() === "log" && message.text().endsWith("passed")) console.log(message.text());
  });
  await page.goto(`${url}__smoke`);
  await page.evaluate(async source => {
    const [{ bootstrap }, { createRemoteBootstrap, createRemotePeer }, { createHttpChannel }] = await Promise.all([
      import("/src/peer.ts"),
      import(`${source}peer/peer.ts`),
      import(`${source}testing/peer/bridge-channel.ts`),
    ]);
    function equal(actual, expected, label) {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
      }
    }
    function ok(result, label) {
      equal(result.ok, true, `${label} (${result.reason ?? ""} ${result.detail ?? ""})`);
      return result.value;
    }
    async function wait(label, read) {
      const deadline = Date.now() + 45_000;
      do {
        const value = await read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
      throw new Error(`${label}: no matching state`);
    }
    window.smoke = { bootstrap, equal, ok, wait, createRemoteBootstrap, createRemotePeer, createHttpChannel };
    ok(await bootstrap.open(), "open browser bootstrap");
  }, source);
  return page;
}

try {
  const port = Number(process.env.SMOKE_PORT ?? 53628);
  const url = `http://127.0.0.1:${port}/`;
  vite = await createServer({
    root: pwa,
    server: { port, strictPort: true },
    plugins: [{
      name: "cross-runtime-smoke",
      configureServer(server) {
        // serve over loopback so Chromium knows the document's network address space.
        server.middlewares.use("/__smoke", (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end("<!doctype html>");
        });
      },
    }],
  });
  await vite.listen();
  browser = await chromium.launch({ headless: true });
  const sluggo = await within("open browser peer harness", blankPage(url));
  const genesis = await within("start TypeScript peer", sluggo.evaluate(async source => {
    const { bootstrap, equal, ok, wait } = window.smoke;
    ok(await bootstrap.createIdentity({ name: "sluggo" }), "create browser identity");
    const state = bootstrap.state();
    equal(state.phase, "ready", "browser bootstrap");
    const snapshot = await wait("browser transport online", async () => {
      const view = await state.peer.snapshot();
      return view.connection === "online" && view;
    });
    equal(snapshot.reachability, "friends", "browser reachability");
    const { createIndexedDbDeviceOpStore } = await import(`${source}devices/idb.ts`);
    const key = snapshot.self.id;
    const ops = await createIndexedDbDeviceOpStore(`hello-pwa-devices-v1-${key}`).list(key);
    equal(ops.length, 1, "fresh device genesis");
    return ops[0];
  }, source));
  const bridgeArgs = ["--cross-runtime", data, JSON.stringify(genesis)];
  const bridge = process.argv[2];
  const endpoints = JSON.parse(await within("build and start Rust peer", start(bridge ?? "cargo", bridge ? bridgeArgs : [
    "run", "--locked", "--quiet", "--manifest-path", manifest, "--example", "remote-invite-bridge",
    "--features", "test-utils,seal", "--", ...bridgeArgs,
  ]), 900_000));
  for (const endpoint of [endpoints.nancy, endpoints.linked]) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const ready = await fetch(`${endpoint}/call?token=${encodeURIComponent(endpoints.token)}`, {
        method: "POST",
        body: JSON.stringify({ method: "bootstrap_state", params: {} }),
        signal: AbortSignal.timeout(1_000),
      }).then(response => response.ok, () => false);
      if (ready) break;
      if (Date.now() >= deadline) throw new Error("Rust bridge did not accept a bootstrap request");
      await delay(50);
    }
  }

  await within("invite, app data, friendship, chat and link", sluggo.evaluate(async endpoints => {
    const { bootstrap, equal, ok, wait, createRemoteBootstrap, createRemotePeer, createHttpChannel } = window.smoke;
    const ts = bootstrap.state().peer;
    const rust = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const authority = (await wait("Rust transport online", async () => {
      const view = await rust.snapshot();
      return view.connection === "online" && view;
    })).self.id;
    const recipient = (await ts.snapshot()).self.id;
    const wall = "wall";
    const rustWall = rust.as(wall);
    const tsWall = ts.as(wall);
    const friends = async peer => (await peer.snapshot()).friends.groups.flatMap(group =>
      group.friends.map(({ person }) => person.id));
    try {
      equal((await rust.snapshot()).reachability, "friends", "Rust reachability");
      equal(await rustWall.send(recipient, "before join"), "refused", "host send before membership");
      const admin = await rust.admin({ kind: "app", id: wall });
      const [code] = await admin.invites.generate({ role: "viewer", recipient, uses: 1 });
      const input = { authority, resource: wall, code };
      equal((await ts.invites.inspect(input)).status, "available", "inspect invite");
      const joined = await ts.invites.redeem(input);
      equal([joined.status, joined.role], ["joined", "viewer"], "redeem invite");
      equal((await admin.invites.list()).find(row => row.code === code)?.uses, 1, "Rust consumed invite once");
      const memberships = (await ts.snapshot()).access.joinedApps;
      equal(memberships.map(row => [row.authority, row.app]), [[authority, wall]], "TypeScript membership");
      equal(await rust.as("other").send(recipient, "wrong app"), "refused", "membership does not grant another app");

      const received = [];
      const listen = peer => peer.subscribe(item => received.push(item));
      const stops = [];
      try {
        for (const peer of [rustWall, tsWall, rust.as("other"), ts.as("other")]) {
          stops.push(ok(await listen(peer), "subscribe to app data"));
        }
        equal(await ts.as("other").send(authority, "wrong app"), "delivered", "wrong-app transport write");
        equal(await rustWall.send(recipient, "from Rust"), "delivered", "Rust app send");
        equal(await tsWall.send(authority, "from TypeScript"), "delivered", "TypeScript app send");
        await wait("both authenticated app events", () => received.some(row => row.from === authority) &&
          received.some(row => row.from === recipient && row.app === wall));
        equal(received.map(({ app, from, body }) => [app, from, body]).sort(), [
          [wall, authority, "from Rust"], [wall, recipient, "from TypeScript"],
        ].sort(), "only joined app traffic");
      } finally {
        stops.forEach(stop => stop());
      }
      equal(await friends(rust), [], "Rust has no friend after join");
      equal(await friends(ts), [], "TypeScript has no friend after join");
      equal((await rust.chat.open(recipient)).reason, "not_a_friend", "Rust chat rejects an app member");
      equal((await ts.chat.open(authority)).reason, "not_a_friend", "TypeScript chat rejects an app authority");
      console.log("invite, join and scoped app data passed");

      ok(await ts.addFriend(authority, "hello from TypeScript"), "send friend request");
      const request = await wait("Rust receives friend request", async () =>
        (await rust.snapshot()).requests.incoming.find(row => row.person.id === recipient));
      ok(await rust.respondToRequest(request.id, "accept"), "accept friend request");
      await wait("both sides become friends", async () =>
        (await friends(rust)).includes(recipient) && (await friends(ts)).includes(authority));
      console.log("friendship passed");

      for (const [sender, receiver, from, to, text] of [
        [ts, rust, recipient, authority, "sealed from TypeScript"],
        [rust, ts, authority, recipient, "sealed from Rust"],
      ]) {
        const thread = ok(await sender.chat.open(to), "open sealed chat");
        ok(await sender.chat.send(thread, { text }), "send sealed chat");
        await wait(`receive ${text}`, async () => (await receiver.chat.threads()).some(({ lastMessage }) =>
          lastMessage?.text === text && lastMessage.author === from));
        await wait(`acknowledge ${text}`, async () => (await sender.chat.threads()).some(({ lastMessage }) =>
          lastMessage?.text === text && lastMessage.status === "delivered"));
      }
      console.log("bidirectional sealed chat passed");

      const linked = createRemoteBootstrap(createHttpChannel(endpoints.linked, endpoints.token).call);
      ok(await linked.open(), "open Rust link bootstrap");
      const stop = linked.subscribe(() => {});
      try {
        const offer = ok(await linked.connectExisting(), "open Rust link offer");
        const link = ok(await ts.devices.linkNewDevice(offer), "start TypeScript link");
        const words = await wait("both devices show link words", () => {
          const joining = linked.state();
          const existing = link.state();
          if (joining.phase === "failed") throw new Error(`joining link failed: ${joining.error.reason}`);
          if (existing.phase === "failed") throw new Error(`existing link failed: ${existing.reason}`);
          return joining.offer?.words?.length === 4 && link.words()?.length === 4 && joining.offer.words;
        });
        equal(link.words(), words, "matching link words");
        link.confirm(true);
        ok(await linked.confirmLink(true), "confirm Rust link");
        const peer = await wait("linked Rust peer ready", () => linked.state().peer);
        const snapshot = await peer.snapshot();
        equal(snapshot.self.id, recipient, "linked identity");
        equal(snapshot.reachability, "friends", "linked device reachability");
        if (snapshot.devices.currentKey === recipient) throw new Error("link reused the root key");
        await wait("TypeScript sees the active linked device", async () =>
          (await ts.snapshot()).devices.entries.some(row =>
            row.key === snapshot.devices.currentKey && row.status === "active"));
      } finally {
        stop();
      }
      console.log("device link passed");
    } finally {
      await ts.close();
    }
  }, endpoints), 180_000);
  assert.equal(children[0].child.exitCode, null, "Rust bridge exited during the smoke");
  console.log("cross-runtime smoke passed");
} finally {
  await browser?.close();
  await vite?.close();
  await Promise.all(children.map(async ({ child, closed }) => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  }));
  await rm(data, { recursive: true, force: true });
}
