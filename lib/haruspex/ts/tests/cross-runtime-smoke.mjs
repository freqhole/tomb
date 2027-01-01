import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { chromium } from "playwright";
import { createServer } from "vite";
import { bridgeReady, irohRelay, spawnJson } from "./local-iroh-relay.mjs";

const pwa = fileURLToPath(new URL("../../examples/hello-pwa/", import.meta.url));
const necropolis = fileURLToPath(new URL("../../examples/necropolis/web/", import.meta.url));
const source = `/@fs${fileURLToPath(new URL("../src/", import.meta.url))}`;
const manifest = fileURLToPath(new URL("../../rust/Cargo.toml", import.meta.url));
const data = `./.cross-runtime-smoke-${randomUUID()}`;
const uiOnly = process.env.SMOKE_UI_ONLY === "1";
const sharesOnly = process.env.SMOKE_SHARES_ONLY === "1";
const stopAfterShares = uiOnly || sharesOnly || process.env.SMOKE_THROUGH_SHARES === "1";
const children = [];
let browser;
let vite;
let relay;

function start(command, args, env) {
  const spawned = spawnJson(command, args, env);
  children.push(spawned);
  return spawned.ready;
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

async function blankPage(url, name) {
  const page = await browser.newPage();
  const diagnostics = name === "fritzi-share" ? "peer.shares.direct" : name === "fritzi" ? "peer.app-access" : "";
  page.on("console", message => {
    if (message.type() === "log" && message.text().endsWith("passed")) console.log(message.text());
    if (name === "fritzi-share" && /^\[hx peer\.shares\.direct\.[a-z-]+\] direct share unavailable$/.test(message.text())) {
      console.log(message.text());
    }
    if (name === "fritzi" && /^\[hx peer\.app-access\.[a-z-]+\]/.test(message.text())) console.log(message.text());
  });
  await page.goto(`${url}__smoke${diagnostics ? `?log=${diagnostics}=debug` : ""}`);
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) console.log("smoke browser document reloaded");
  });
  await page.evaluate(async ({ source, name }) => {
    const [
      { bootstrap }, { createRemoteBootstrap, createRemotePeer, createPeerSocialSnapshot }, { createHttpChannel },
      { start }, { systemClock, randomIds }, { world }, { personaSchema }, { decodeShareToken, shareFragment },
    ] = await Promise.all([
      import("/src/peer.ts"),
      import(`${source}peer/peer.ts`),
      import(`${source}testing/peer/bridge-channel.ts`),
      import(`${source}testing/peer/persona.ts`),
      import(`${source}peer/clock.ts`),
      import(`${source}testing/world/world.generated.ts`),
      import(`${source}testing/world/persona.ts`),
      import(`${source}share/codec.ts`),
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
    ok(await bootstrap.open(), "open browser bootstrap");
    ok(await bootstrap.createIdentity({ name }), "create browser identity");
    const state = bootstrap.state();
    equal(state.phase, "ready", "browser bootstrap");
    const peer = state.peer;
    await wait("browser transport online", async () => (await peer.snapshot()).connection === "online");
    const startBot = (persona, owner) => start(peer, personaSchema.parse(world.personas[persona]),
      systemClock, randomIds, { owner });
    async function befriend(host, introduction) {
      const authority = (await host.snapshot()).self.id;
      const visitor = (await peer.snapshot()).self.id;
      ok(await peer.addFriend(authority, introduction), "send friend request");
      const request = await wait("host receives friend request", async () =>
        (await host.snapshot()).requests.incoming.find(row => row.person.id === visitor));
      ok(await host.respondToRequest(request.id, "accept"), "accept friend request");
      const friends = async (side, of) => (await side.snapshot()).friends.groups.some(group =>
        group.friends.some(row => row.person.id === of));
      await wait("both become friends", async () => await friends(peer, authority) && await friends(host, visitor));
    }
    window.smoke = {
      peer, equal, ok, wait, startBot, befriend, createRemoteBootstrap, createRemotePeer, createHttpChannel,
      decodeShareToken, shareFragment,
      async storedBrowserShare(owner, id) {
        const [{ createIndexedDbSocialStore }, { createSocialInboxStore }, { inboxItemToWire }] = await Promise.all([
          import(`${source}social/store/idb.ts`),
          import(`${source}inbox/social-store.ts`),
          import(`${source}inbox/record.ts`),
        ]);
        const database = `hello-pwa-social-v1-${owner}`;
        if (!(await indexedDB.databases()).some(({ name }) => name === database)) {
          throw new Error("Fritzi's IndexedDB social store is missing");
        }
        const store = createIndexedDbSocialStore(database, createPeerSocialSnapshot(owner));
        const item = ok(await createSocialInboxStore(store).get(id), "read committed browser share");
        if (!item) throw new Error("browser share was not committed");
        return inboxItemToWire(item);
      },
    };
  }, { source, name });
  return page;
}

// checkpoint 1, step 1 through the real hello PWA screens: the Rust host shares a one-use viewer link,
// a brand-new person opens it, creates an identity and joins with no friend request or approval.
async function joinByLinkThroughScreens(url, endpoints, name = "rollo") {
  const host = await browser.newPage();
  await host.goto(`${url}__smoke`);
  const fragment = await host.evaluate(async ({ source, endpoints }) => {
    const [{ createRemotePeer }, { createHttpChannel }, { shareFragment }] = await Promise.all([
      import(`${source}peer/peer.ts`),
      import(`${source}testing/peer/bridge-channel.ts`),
      import(`${source}share/codec.ts`),
    ]);
    const rust = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const admin = await rust.admin({ kind: "app", id: "wall" });
    const [code] = await admin.invites.generate({ role: "viewer", uses: 1 });
    window.host = { rust, admin, code, before: await admin.members.list() };
    return shareFragment(await admin.invites.payload(code));
  }, { source, endpoints });

  const page = await browser.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto(`${url}${fragment}`);
  // fluent isolates variables with bidi marks, so names are matched across non-word characters.
  await page.getByText(/nancy\W+invited you to/).waitFor();
  await page.getByRole("button", { name: "create an identity" }).click();
  await page.getByRole("textbox", { name: "display name" }).fill(name);
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.getByRole("button", { name: "create identity", exact: true }).click();
  await page.getByText("details from the link, not yet checked.").waitFor();
  // the first click must join: the peer starts its own transport for the join and waits for it.
  await page.getByRole("button", { name: /^join\W+the wall\W*$/ }).click();
  await page.getByText(/you joined\W+the wall\W+as\W+viewer/).waitFor();
  await page.getByRole("button", { name: "done", exact: true }).click();
  await page.getByRole("button", { name: "add people", exact: true }).waitFor();

  const hostView = await host.evaluate(async () => {
    const { rust, admin, code, before } = window.host;
    const added = (await admin.members.list()).filter(row => !before.some(old => old.id === row.id));
    const { friends, requests } = await rust.snapshot();
    return {
      added: added.map(({ role, status }) => [role, status]),
      uses: (await admin.invites.list()).find(row => row.code === code)?.uses,
      pending: (await admin.requests.list()).length,
      friends: friends.groups.flatMap(group => group.friends).length,
      requests: requests.incoming.length,
    };
  });
  await Promise.all([host.context().close(), page.context().close()]);
  assert.deepEqual(hostView, {
    added: [["viewer", "active"]], uses: 1, pending: 0, friends: 0, requests: 0,
  }, "host sees one new active viewer without an approval or friend request");
  console.log("join by link through the screens passed");
}

// visitors use hello PWA; nancy hosts on the Rust bridge and approves from her linked Necropolis window.
async function hostConsole(url, endpoints) {
  const host = await browser.newPage();
  await host.goto(`${url}__smoke`);
  await host.evaluate(async ({ source, endpoints }) => {
    const [{ createRemotePeer }, { createHttpChannel }, { shareFragment }] = await Promise.all([
      import(`${source}peer/peer.ts`),
      import(`${source}testing/peer/bridge-channel.ts`),
      import(`${source}share/codec.ts`),
    ]);
    const connect = endpoint => createRemotePeer(createHttpChannel(endpoint, endpoints.token));
    const rust = connect(endpoints.nancy);
    async function wait(label, read) {
      const deadline = Date.now() + 45_000;
      do {
        const value = await read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
      throw new Error(`${label}: no matching state`);
    }
    const self = (await wait("Rust transport online", async () => {
      const view = await rust.snapshot();
      return view.connection === "online" && view;
    })).self;
    window.host = {
      rust, self, wait, shareFragment, admin: await rust.admin({ kind: "app", id: "wall" }),
      linked: () => connect(endpoints.linked),
      // as the API chat stage does: each chat change waits for nancy's chat outbox to settle. the first message to
      // a new friend also seals a copy for nancy's linked device, which does not take it until it can open it;
      // nancy's outbox then delivers it on its first scheduled retry, a minute later (measured 61.4 s). so the wait
      // also covers a row's first scheduled retry.
      settled: async target => {
        const deadline = Date.now() + 45_000;
        for (;;) {
          const { items } = await rust.outbox.list({ kind: "chat-message", target });
          const waiting = items.filter(row => row.status !== "delivered");
          if (!waiting.length) return;
          const retry = Math.max(0, ...waiting.map(row => row.nextAttemptAt - row.firstSentAt <= 75_000 ? row.nextAttemptAt : 0)) + 15_000;
          if (Date.now() >= Math.max(deadline, retry)) {
            throw new Error(`nancy's chat outbox settled: no matching state ${JSON.stringify(waiting)}`);
          }
          await new Promise(resolve => setTimeout(resolve, 150));
        }
      },
    };
  }, { source, endpoints });
  return host;
}

// a fresh person sets up hello PWA through its first-run screens.
async function personThroughScreens(url, name) {
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(30_000);
  await page.goto(url);
  await page.getByRole("button", { name: "create an identity" }).click();
  await page.getByRole("textbox", { name: "display name" }).fill(name);
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.getByRole("button", { name: "create identity", exact: true }).click();
  await page.getByRole("button", { name: "add people", exact: true }).waitFor();
  await page.locator('.hx-workspace__controls [data-presence="online"]').waitFor({ timeout: 90_000 });
  return page;
}

// the person opens nancy's profile link and sends a friend request; nancy accepts it.
async function befriendThroughScreens(url, host, page, name) {
  await page.goto(`${url}#friend/${await host.evaluate(() => window.host.self.id)}`);
  await page.getByRole("textbox", { name: "introduction" }).fill(`hello from ${name}`);
  await page.getByRole("button", { name: "send request", exact: true }).click();
  const id = await host.evaluate(async name => {
    const { rust, wait } = window.host;
    const request = await wait(`nancy receives ${name}'s friend request`, async () =>
      (await rust.snapshot()).requests.incoming.find(row =>
        row.status === "pending" && row.person.name === name && row.introduction === `hello from ${name}`));
    await rust.respondToRequest(request.id, "accept");
    return request.person.id;
  }, name);
  await page.getByRole("button", { name: "nancy", exact: true }).waitFor();
  return id;
}

// from the friends list: nancy's card, her details, then her app.
const wallButton = /^open\W+(?:the )?wall\W+by\W+nancy\W*$/;
// the person's own row for nancy's app in the friends list, once they have joined it.
const wallRow = page => page.getByRole("list", { name: "friends", exact: true }).getByRole("listitem")
  .filter({ has: page.getByRole("button", { name: wallButton }) });

async function openNancysWall(page) {
  const savedWall = wallRow(page).getByRole("button", { name: wallButton });
  if (await savedWall.isVisible()) {
    await savedWall.click();
  } else {
    await page.getByRole("region", { name: "friends", exact: true }).getByRole("button", { name: "nancy", exact: true }).click();
    await page.getByRole("button", { name: /nancy the wall/ }).click();
    await page.getByRole("list", { name: "apps", exact: true }).getByRole("button", { name: wallButton }).click();
  }
  return page.getByRole("region", { name: /^(?:the )?wall$/ });
}

// steps 2 and 6 share the request so the same pair of screens proves both directions.
async function friendAsksThroughScreens(url, host, page, second, endpoints) {
  const fritzi = await befriendThroughScreens(url, host, page, "fritzi");
  const butch = await befriendThroughScreens(url, host, second, "butch");
  const secondWall = await openNancysWall(second);
  const secondMessage = "butch would like to visit";
  await secondWall.getByRole("textbox", { name: "message" }).fill(secondMessage);
  await secondWall.getByRole("button", { name: "ask for access", exact: true }).click();
  await secondWall.getByText("request sent; waiting for an admin to respond").waitFor();
  const wall = await openNancysWall(page);
  const message = "it's fritzi, from the bakery";
  await wall.getByRole("textbox", { name: "message" }).fill(message);
  await wall.getByRole("button", { name: "ask for access", exact: true }).click();
  await wall.getByText("request sent; waiting for an admin to respond").waitFor();
  const before = await host.evaluate(async ({ fritzi, butch }) => {
    const { admin, wait } = window.host;
    const request = await wait("nancy sees fritzi's access request", async () =>
      (await admin.requests.list()).find(row => row.status === "pending" && row.nodeId === fritzi));
    const other = await wait("nancy sees butch's access request", async () =>
      (await admin.requests.list()).find(row => row.status === "pending" && row.nodeId === butch));
    return { request, other, members: await admin.members.list() };
  }, { fritzi, butch });
  assert.deepEqual([before.request.name, before.request.message], ["fritzi", message]);
  assert.deepEqual([before.other.name, before.other.message], ["butch", secondMessage]);
  const phoneKey = await phoneApprovesThroughScreens(host, endpoints, message);
  const added = await host.evaluate(async before => (await window.host.admin.members.list())
    .filter(row => !before.some(old => old.id === row.id)), before.members);
  assert.deepEqual(added.map(({ name, role, status }) => [name, role, status]),
    [["fritzi", "viewer", "active"]], "only fritzi gained access on the desktop");
  const remaining = await host.evaluate(async id =>
    (await window.host.admin.requests.list()).find(row => row.id === id), before.other.id);
  assert.equal(remaining?.status, "pending", "butch's separate request remains pending");
  await secondWall.getByText("request sent; waiting for an admin to respond").waitFor();
  assert.equal(await secondWall.getByText("you have access to this app").isVisible(), false);
  const db = new DatabaseSync(`${data}/haruspex.db`, { readOnly: true });
  try {
    const grant = db.prepare(`
      SELECT granted_by AS actor FROM role_grantz
      WHERE resource_kind = 'app' AND resource_id = 'wall' AND subject_kind = 'identity'
        AND replace(subject_id, '-', '') = ? AND role = 'viewer' AND removed_at IS NULL
    `).get(added[0].id);
    assert.equal(grant?.actor, phoneKey, "the approval records the authenticated phone as the actor");
    assert.equal(db.prepare("SELECT 1 FROM device_nodez WHERE node_id = ?").get(phoneKey), undefined,
      "the newly linked phone was not registered in the desktop app database");
  } finally {
    db.close();
  }
  await wall.getByText("you have access to this app").waitFor({ timeout: 60_000 });
  await wallRow(page).getByText("joined", { exact: true }).waitFor();
  console.log("walkthrough steps 2 and 6, a friend asks and nancy approves from her linked device, passed");
}

async function phoneApprovesThroughScreens(host, endpoints, message) {
  const server = await createServer({
    root: necropolis, server: { hmr: false, ws: false, watch: null }, plugins: relay.plugins,
  });
  const phone = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] });
  phone.setDefaultTimeout(45_000);
  try {
    await server.listen(0);
    const address = server.httpServer.address();
    const bridge = new URLSearchParams({ bridge: endpoints.linked, token: endpoints.token });
    await phone.goto(`http://127.0.0.1:${address.port}/?${bridge}`);
    await phone.getByRole("button", { name: "link to an existing identity" }).click();
    await phone.getByRole("button", { name: "copy link offer", exact: true }).click();
    const offer = await phone.evaluate(() => navigator.clipboard.readText());
    const words = await host.evaluate(async offer => {
      const { rust, wait } = window.host;
      const result = await rust.devices.linkNewDevice(offer);
      if (!result.ok) throw new Error(`nancy could not start the link: ${result.reason}`);
      const link = result.value;
      window.host.phoneLink = link;
      window.host.stopPhoneLink = link.subscribe(() => {});
      return wait("nancy sees the matching words", () => {
        const state = link.state();
        if (state.phase === "failed") throw new Error(`nancy's link failed: ${state.reason}`);
        const words = link.words();
        return words?.length === 4 && words;
      });
    }, offer);
    await phone.getByText(words.join(" "), { exact: true }).waitFor();
    await host.evaluate(() => { window.host.phoneLink.confirm(true); });
    await phone.getByRole("button", { name: "the words match", exact: true }).click();
    await phone.getByRole("button", { name: /nancy\W+panel/ }).click();
    await phone.getByRole("tab", { name: "notifications", exact: true }).click();
    const request = phone.getByRole("article", { name: /fritzi\W+asks for access to\W+.*wall/ })
      .filter({ hasText: message });
    await request.getByRole("button", { name: /^approve as\W+viewer/ }).click();
    await request.waitFor({ state: "detached" });
    const linked = await host.evaluate(async () => {
      const { self, devices } = await window.host.linked().snapshot();
      return { identity: self.id, device: devices.currentKey };
    });
    const nancy = await host.evaluate(() => window.host.self.id);
    assert.equal(linked.identity, nancy);
    assert.notEqual(linked.device, nancy, "the phone uses its own linked device key");
    return linked.device;
  } catch (error) {
    throw new Error(`${error.message}\nlinked device's screen:\n${await phone.locator("body").ariaSnapshot()}`, { cause: error });
  } finally {
    await host.evaluate(() => window.host.stopPhoneLink?.());
    await phone.context().close();
    await server.close();
  }
}

// step 3: nancy sends a friend an invite from the friend picker; it arrives in his inbox and he joins.
async function friendInviteThroughScreens(url, host, page) {
  await page.getByRole("button", { name: "add people", exact: true }).click();
  await page.getByRole("menuitem", { name: "share my profile" }).click();
  await page.getByRole("button", { name: "copy my profile" }).click();
  const profile = await page.evaluate(() => navigator.clipboard.readText());
  await host.evaluate(async profile => {
    const result = await window.host.rust.addFriend(profile, "hello from nancy");
    if (!result.ok) throw new Error(`nancy's friend request failed: ${result.reason}`);
  }, profile);
  await page.getByRole("button", { name: "notifications", exact: true }).click();
  const requests = page.getByRole("region", { name: "requests", exact: true });
  // the request names nancy here; the raw-key finding was seen on a linked device (step 6).
  const request = requests.getByRole("article", { name: /^incoming request\W+nancy\W*$/ });
  await request.getByText("hello from nancy").waitFor();
  await request.getByRole("button", { name: "accept", exact: true }).click();
  await page.getByRole("region", { name: "friends", exact: true }).getByRole("button", { name: "nancy", exact: true }).waitFor();
  await requests.getByText("no requests", { exact: true }).waitFor();
  await requests.getByRole("button", { name: /^resolved\W*1$/ }).click();
  await request.getByText("accepted", { exact: true }).waitFor();
  await requests.getByRole("button", { name: /^resolved\W*1$/ }).click();

  await host.evaluate(async ({ url, sluggo }) => {
    const { rust, admin, wait, shareFragment } = window.host;
    await wait("nancy sees sluggo as a friend", async () => (await rust.snapshot()).friends.groups.some(group =>
      group.friends.some(row => row.person.id === sluggo)));
    // what "send to a friend" does: a one-use invite bound to him, sent as a share to his inbox.
    const [code] = await admin.invites.generate({ role: "viewer", uses: 1, expiresHours: 24 * 7, recipient: sluggo });
    const link = `${url}${shareFragment(await admin.invites.payload(code))}`;
    const result = await rust.shares.send({
      recipients: [{ kind: "friend", peer: sluggo }], appId: "wall", expiresAt: Date.now() + 7 * 24 * 3_600_000,
      summary: { title: "invite to the wall", subtitle: "viewer" }, payloadRef: { target: "app", url: link },
    });
    if (result.value?.delivery.delivered[0] !== sluggo) throw new Error("nancy's invite did not reach sluggo directly");
    window.host.sluggo = { id: sluggo, code, before: await admin.members.list() };
  }, { url, sluggo: profile });
  await requests.getByRole("button", { name: /^open\W+shared\W+invite to the wall/ }).click();
  await page.getByText("details from the link, not yet checked.").waitFor();
  await page.getByRole("button", { name: /^join\W+the wall\W*$/ }).click();
  await page.getByText(/you joined\W+the wall\W+as\W+viewer/).waitFor({ timeout: 90_000 });
  await page.getByRole("button", { name: "done", exact: true }).click();
  await wallRow(page).getByText("joined", { exact: true }).waitFor();
  const joined = await host.evaluate(async () => {
    const { admin, sluggo } = window.host;
    const added = (await admin.members.list()).filter(row => !sluggo.before.some(old => old.id === row.id));
    sluggo.member = added[0]?.id;
    return [added.map(({ role, status }) => [role, status]), (await admin.invites.list()).find(row => row.code === sluggo.code)?.uses, added[0]?.name];
  });
  const [added, uses, memberName] = joined;
  assert.deepEqual([added, uses], [[["viewer", "active"]], 1], "sluggo joined once as a viewer with his bound invite");
  assert.equal(memberName, "sluggo", "nancy's member listing uses sluggo's display name");
  console.log("walkthrough step 3, a friend joins by a sent invite, passed");
}

// step 4: nancy removes sluggo; he can no longer use the app.
async function removalThroughScreens(host, page, bystander) {
  const wall = await openNancysWall(page);
  await wall.getByText("you have access to this app").waitFor();
  const bystanderWall = await openNancysWall(bystander);
  await bystanderWall.getByText("you have access to this app").waitFor();
  const { authority, refused, before, after } = await host.evaluate(async () => {
    const { rust, admin, self, sluggo } = window.host;
    const before = (await admin.members.list()).find(row => row.name === "fritzi");
    await admin.members.remove(sluggo.member);
    const after = (await admin.members.list()).find(row => row.name === "fritzi");
    return { authority: self.id, before, after, refused: await rust.as("wall").send(sluggo.id, "after removal") };
  });
  assert.ok(before, "fritzi's grant exists before sluggo's removal");
  assert.deepEqual(after, before, "sluggo's removal leaves fritzi's grant unchanged");
  assert.equal(refused, "refused", "nancy's app refuses sluggo after removal");
  const sent = await page.evaluate(async authority => {
    const { bootstrap } = await import("/src/peer.ts");
    const state = bootstrap.state();
    if (state.phase !== "ready") throw new Error("sluggo's peer is not ready");
    return state.peer.as("wall").send(authority, "after removal");
  }, authority);
  assert.equal(sent, "refused", "sluggo's app send sees an authoritative refusal");
  await wallRow(page).getByText("joined", { exact: true }).waitFor({ state: "detached" });
  await wall.getByText("you have access to this app").waitFor({ state: "detached" });
  await bystanderWall.getByText("you have access to this app").waitFor();
  await wallRow(bystander).getByText("joined", { exact: true }).waitFor();
  const bystanderAccess = await bystander.evaluate(async authority => {
    const { bootstrap } = await import("/src/peer.ts");
    const state = bootstrap.state();
    if (state.phase !== "ready") throw new Error("fritzi's peer is not ready");
    return state.peer.access.checkAppAccess(authority, "wall");
  }, authority);
  assert.equal(bystanderAccess, "granted", "the authority still grants fritzi access");
  const message = "may i rejoin the wall?";
  await wall.getByRole("textbox", { name: "message" }).fill(message);
  await wall.getByRole("button", { name: "ask for access", exact: true }).click();
  await wall.getByText("request sent; waiting for an admin to respond").waitFor();
  assert.equal(await page.getByText("could not apply the change.").isVisible(), false);
  await host.evaluate(async message => {
    const { admin, sluggo, wait } = window.host;
    await wait("nancy sees sluggo's new access request", async () =>
      (await admin.requests.list()).find(row =>
        row.status === "pending" && row.nodeId === sluggo.id && row.message === message));
  }, message);
  console.log("walkthrough step 4, refusal clears access and a fresh request reaches nancy, passed");
}

// step 5: nancy and irma chat; irma sees the edit and delete; clearing affects only the one who clears.
async function chatThroughScreens(url, host, page) {
  const irma = await befriendThroughScreens(url, host, page, "irma");
  const chatWindow = Date.now();
  await host.evaluate(async irma => {
    const { rust, wait } = window.host;
    await wait("nancy sees irma as a friend", async () => (await rust.snapshot()).friends.groups
      .some(group => group.friends.some(row => row.person.id === irma)));
    const thread = (await rust.chat.open(irma)).value;
    const first = (await rust.chat.send(thread, { text: "hello irma, from nancy" })).value;
    window.host.irma = { id: irma, thread, first };
    await window.host.settled(irma);
  }, irma);
  await page.getByRole("button", { name: "nancy online", exact: true }).click();
  const chat = page.getByRole("region", { name: "nancy", exact: true });
  // a message row by its own text, not by a quote of it.
  const message = text => chat.getByRole("listitem")
    .filter({ has: page.getByRole("paragraph").filter({ hasText: new RegExp(`^${text}`) }) });
  const first = message("hello irma, from nancy");
  await first.waitFor({ timeout: 60_000 });
  await first.hover();
  await first.getByRole("button", { name: "reply", exact: true }).click();
  await chat.getByRole("textbox", { name: "message" }).fill("hi nancy, irma here");
  await chat.getByRole("button", { name: "send", exact: true }).click();
  await host.evaluate(async () => {
    const { rust, wait, irma } = window.host;
    await wait("nancy sees irma's quoted reply", async () =>
      (await rust.chat.messages(irma.thread).before(undefined, 100)).items.some(row =>
        row.author === irma.id && row.text === "hi nancy, irma here" && row.reply?.to === irma.first));
  });
  await first.hover();
  await first.getByRole("button", { name: "add reaction", exact: true }).click();
  await chat.getByRole("toolbar", { name: "pick a reaction" }).getByRole("button", { name: "👍", exact: true }).click();
  await first.getByRole("button", { name: /👍\W+1\W+reaction/ }).waitFor();
  // as the API chat stage does: irma's inbound budget allows nancy 20 messages a minute, so wait it out.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, chatWindow + 60_000 - Date.now())));
  await host.evaluate(async () => {
    const { rust, wait, settled, irma } = window.host;
    const row = async () => (await rust.chat.messages(irma.thread).before(undefined, 100)).items.find(row => row.id === irma.first);
    await wait("nancy sees irma's reaction", async () => (await row())?.reactions?.some(r => r.by.includes(irma.id)));
    await settled(irma.id);
    await rust.chat.edit(irma.thread, irma.first, "hello irma, edited by nancy");
  });
  const edited = message("hello irma, edited by nancy");
  await edited.getByText("edited", { exact: true }).waitFor({ timeout: 60_000 });
  const reply = message("hi nancy, irma here");
  await reply.getByRole("button", { name: /hello irma, edited by nancy/ }).waitFor();
  await host.evaluate(async () => {
    const { rust, settled, irma } = window.host;
    await settled(irma.id);
    await rust.chat.remove(irma.thread, irma.first);
  });
  await chat.getByText("message deleted", { exact: true }).waitFor({ timeout: 90_000 });
  await reply.getByText("original message deleted").waitFor();
  const cleared = await host.evaluate(async () => {
    const { rust, settled, irma } = window.host;
    await settled(irma.id);
    const result = await rust.chat.clear(irma.thread);
    if (!result.ok) throw new Error(`nancy could not clear the conversation: ${JSON.stringify(result)}`);
    return (await rust.chat.messages(irma.thread).before(undefined, 100)).items.filter(row => !row.deleted || row.text !== "");
  });
  assert.deepEqual(cleared, [], `nancy's cleared history keeps only scrubbed tombstones: ${JSON.stringify(cleared)}`);
  await delay(2_000);
  await reply.waitFor();
  await page.getByRole("button", { name: /^actions for\W+nancy\W*$/ }).click();
  await page.getByRole("menuitem", { name: "clear conversation" }).click();
  await chat.getByRole("region", { name: "clear this conversation's messages from this device only?" })
    .getByRole("button", { name: "clear conversation", exact: true }).click();
  await reply.waitFor({ state: "detached" });
  await chat.getByText("message deleted", { exact: true }).waitFor({ state: "detached" });
  console.log("walkthrough step 5, chat with irma, passed");
}

async function walkThroughScreens(url, endpoints) {
  const host = await hostConsole(url, endpoints);
  const failures = [];
  let bystander;
  try {
    for (const [name, steps] of [
      ["fritzi", async page => {
        const second = await personThroughScreens(url, "butch");
        try {
          await friendAsksThroughScreens(url, host, page, second, endpoints);
        } finally {
          await second.context().close();
        }
      }],
      ["sluggo", async page => {
        await friendInviteThroughScreens(url, host, page);
        if (!bystander) throw new Error("fritzi's bystander page is unavailable");
        await removalThroughScreens(host, page, bystander);
      }],
      ["irma", page => chatThroughScreens(url, host, page)],
    ]) {
      const page = await personThroughScreens(url, name);
      const logs = [];
      page.on("console", message => {
        if (["warning", "error"].includes(message.type())) logs.push(message.text());
      });
      try {
        await steps(page);
        if (name === "fritzi") bystander = page;
      } catch (error) {
        const outbox = await host.evaluate(async () => ({
          undelivered: (await window.host.rust.outbox.list({})).items.filter(row => row.status !== "delivered"),
          devices: (await window.host.rust.snapshot()).devices,
          linked: await window.host.linked().snapshot().then(view => ({ connection: view.connection, devices: view.devices })),
        })).catch(failure => failure.message);
        failures.push(new Error([
          error.message, `${name}'s screen:\n${await page.locator("body").ariaSnapshot()}`,
          `nancy's undelivered outbox: ${JSON.stringify(outbox)}`, `${name}'s console:\n${logs.join("\n")}`,
        ].join("\n"), { cause: error }));
      } finally {
        if (page !== bystander) await page.context().close();
      }
    }
  } finally {
    await bystander?.context().close();
    await host.context().close();
  }
  if (failures.length) {
    throw new AggregateError(failures, failures.map(error => error.message).join("\n\n"));
  }
}

function assertDirectShares(transfers) {
  const db = new DatabaseSync(`${data}/haruspex.db`, { readOnly: true });
  try {
    const read = db.prepare(`
      SELECT record_id AS id, rev, updated_at, deleted_at, v, record_json
      FROM social_records WHERE owner_peer_key = ? AND record_kind = 'inbox_item' AND record_id = ?
    `);
    for (const { from, to, draft, output, browserRow, bridgeOutput } of transfers) {
      let item = browserRow;
      if (item === undefined) {
        const row = read.get(to, output.itemId);
        assert(row, "TypeScript → Rust: share was not committed to SQLite");
        const { record_json, ...envelope } = row;
        try {
          item = { ...JSON.parse(record_json).value, ...envelope };
        } catch {
          throw new Error("TypeScript → Rust: invalid stored share JSON");
        }
      }
      const { updated_at, ...stored } = item;
      assert(Number.isSafeInteger(updated_at) && updated_at > 0 && updated_at < draft.expiresAt,
        "stored share has a valid receive time before expiry");
      assert(/^[a-f0-9]{64}$/.test(stored.id), "stored share has a deterministic-format id");
      const expected = {
        itemId: stored.id, recipientCount: 1, expiresAt: draft.expiresAt,
        delivery: { delivered: [to], deferred: [], failed: [] },
      };
      assert(isDeepStrictEqual(output, expected), "send output identifies exactly one committed share");
      if (browserRow !== undefined) {
        assert(isDeepStrictEqual(bridgeOutput, expected), "Rust bridge emits the exact shell output");
      }
      assert(isDeepStrictEqual(stored, {
        id: output.itemId, rev: 1, deleted_at: null, v: 1, kind: "share", app: draft.appId, from, to: [to],
        summary: { ...draft.summary, thumbnail: null }, offer: null, open: [draft.payloadRef],
        actions: ["dismiss", "open"], state: "new", expires_at: draft.expiresAt, ext: {}, extra: {},
      }), "committed share matches the authenticated sender, recipient and exact draft payload");
    }
  } finally {
    db.close();
  }
}

try {
  const port = Number(process.env.SMOKE_PORT ?? 53628);
  const url = `http://127.0.0.1:${port}/`;
  relay = await within("iroh relay setup", irohRelay(), 10_000);
  vite = await createServer({
    root: pwa,
    server: { port, strictPort: true, hmr: false, ws: false },
    plugins: [...relay.plugins, {
      name: "cross-runtime-smoke",
      config(config) {
        // null in inline options is skipped when Vite merges the example config.
        (config.server ??= {}).watch = null;
      },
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
  browser = await chromium.launch({ headless: true, args: relay.args });
  const bridgeArgs = ["--cross-runtime", data];
  const bridge = process.argv[2];
  const endpoints = await within("build and start Rust peer", start(bridge ?? "cargo", bridge ? bridgeArgs : [
    "run", "--locked", "--quiet", "--manifest-path", manifest, "--example", "remote-invite-bridge",
    "--features", "test-utils,seal", "--", ...bridgeArgs,
  ], relay.env), 900_000);
  for (const endpoint of [endpoints.nancy, endpoints.linked]) await bridgeReady(endpoint, endpoints.token);

  const failures = [];
  if (!sharesOnly) await within("join by link through the screens", joinByLinkThroughScreens(url, endpoints), 180_000)
    .catch(error => failures.push(error));
  // ui path only: before the API stages it leaves nancy with friends they expect her not to have, and after them
  // the iroh relay throttles the browser peers ("rate-limiting this endpoint") and nancy's requests stall.
  if (uiOnly) await within("walkthrough steps 2 to 6 through the screens", walkThroughScreens(url, endpoints), 600_000)
    .catch(error => failures.push(error));
  const rollo = sharesOnly || uiOnly ? undefined : await within("open fresh browser peer", blankPage(url, "rollo"));
  if (rollo) await within("invite, app data, removal and link", rollo.evaluate(async endpoints => {
    const {
      peer: ts, equal, ok, wait, startBot, createRemoteBootstrap, createRemotePeer, createHttpChannel,
      decodeShareToken, shareFragment,
    } = window.smoke;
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
      equal((await ts.snapshot()).reachability, "friends", "browser reachability");
      equal(await rustWall.send(recipient, "before join"), "refused", "host send before membership");
      const admin = await rust.admin({ kind: "app", id: wall });
      const before = await admin.members.list();
      const [code] = await admin.invites.generate({ role: "viewer", uses: 1 });
      const invite = decodeShareToken(shareFragment(await admin.invites.payload(code)));
      if (invite?.kind !== "invite") throw new Error("could not decode the app invite link");
      const { nodeId, resourceId } = invite;
      const input = { authority: nodeId, resource: resourceId, code: invite.code };
      const inspected = await wait("fresh browser reaches invite authority", async () => {
        const { status } = await ts.invites.inspect(input);
        return status !== "unreachable" && status;
      });
      equal(inspected, "unavailable", "inspect without proof cannot identify the fresh visitor");
      equal(await admin.members.list(), before, "inspect did not add a member");
      equal((await admin.invites.list()).find(row => row.code === code)?.uses, 0, "inspect did not consume the invite");
      const bot = startBot("rollo", authority);
      try {
        const confirmation = await bot.runCommand(authority, `/redeem-invite ${nodeId} ${resourceId} ${invite.code}`);
        if (!confirmation.endsWith("i joined the app.") || confirmation.includes(code)) {
          throw new Error("bot did not safely confirm redemption");
        }
      } finally {
        await bot.close();
      }
      equal((await admin.invites.list()).find(row => row.code === code)?.uses, 1, "Rust consumed invite once");
      equal((await ts.invites.inspect(input)).status, "joined", "inspect from the admitted visitor");
      const added = (await admin.members.list()).filter(row => !before.some(old => old.id === row.id));
      equal(added.map(row => [row.role, row.status]), [["viewer", "active"]], "host sees the new member");
      equal(await admin.requests.list(), [], "invite needed no approval");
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
      for (const peer of [rust, ts]) {
        const { incoming, outgoing } = (await peer.snapshot()).requests;
        equal([incoming.length, outgoing.length], [0, 0], "joining did not send a friend request");
      }
      equal((await rust.chat.open(recipient)).reason, "not_a_friend", "Rust chat rejects an app member");
      equal((await ts.chat.open(authority)).reason, "not_a_friend", "TypeScript chat rejects an app authority");
      console.log("invite, join and scoped app data passed");

      await admin.members.remove(added[0].id);
      equal((await admin.members.list()).some(row => row.id === added[0].id), false, "member removed");
      equal(await rustWall.send(recipient, "after removal"), "refused", "removed member refused");
      console.log("remove and refuse passed");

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
        const phones = { label: "rollo's private phone", icon: "tablet" };
        const laptop = { label: "rollo's private laptop", icon: "laptop" };
        ok(await ts.devices.editDeviceAppearance(snapshot.devices.currentKey, phones), "set private phone appearance in TypeScript");
        await wait("linked Rust peer receives its private appearance", async () =>
          (await peer.snapshot()).devices.entries.some(row =>
            row.key === snapshot.devices.currentKey && row.label === phones.label && row.icon === phones.icon));
        ok(await peer.devices.editDeviceAppearance(recipient, laptop), "set private laptop appearance in Rust");
        await wait("linked TypeScript peer receives its private appearance", async () =>
          (await ts.snapshot()).devices.entries.some(row =>
            row.key === recipient && row.label === laptop.label && row.icon === laptop.icon));
        console.log("private device appearance sync in both directions passed");
      } finally {
        stop();
      }
      console.log("device link passed");
    } finally {
      await ts.close();
    }
  }, endpoints), 180_000).catch(error => failures.push(error));

  const fritzi = sharesOnly || uiOnly ? undefined : await within("open Fritzi's browser peer", blankPage(url, "fritzi"));
  if (fritzi) await within("friend asks, Nancy approves, and the friend leaves", fritzi.evaluate(async endpoints => {
    const { peer: ts, equal, ok, wait, startBot, befriend, createRemotePeer, createHttpChannel } = window.smoke;
    const rust = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const authority = (await rust.snapshot()).self.id;
    const requester = (await ts.snapshot()).self.id;
    const wall = "wall";
    const admin = await rust.admin({ kind: "app", id: wall });
    const bot = startBot("fritzi", authority);
    try {
      await befriend(rust, "hello from Fritzi");
      equal((await ts.snapshot()).access.joinedApps, [], "friendship grants no app access");
      equal(await rust.as(wall).send(requester, "before approval"), "refused", "host refuses friend before approval");

      const reply = await bot.runCommand(authority, `/ask-access ${authority} ${wall}`);
      equal(reply.endsWith("i asked for app access."), true, "Fritzi confirms requesting access");
      const request = await wait("Nancy sees Fritzi's app access request", async () =>
        (await admin.requests.list()).find(row => row.nodeId === requester && row.status === "pending"));
      equal((await ts.snapshot()).access.joinedApps, [], "request alone grants no access");
      await admin.requests.decide(request.id, { kind: "accept", role: "member" });
      await wait("Fritzi can use the app", async () => (await ts.snapshot()).access.joinedApps.some(row =>
        row.authority === authority && row.app === wall));
      const access = await ts.access.checkAppAccess(authority, wall);
      let received = false;
      const stop = ok(await ts.as(wall).subscribe(row => {
        if (row.from === authority && row.body === "after approval") received = true;
      }), "subscribe to approved app data");
      try {
        equal(await rust.as(wall).send(requester, "after approval"), "delivered", "host delivers app data to Fritzi");
        await wait("Fritzi receives the approved app data", () => received);
      } finally {
        stop();
      }
      console.log("friend asks and Nancy approves passed");
      const beforeLeave = await admin.members.list({ includeRemoved: true });
      const member = beforeLeave.find(row => row.name === "fritzi" && row.role === "member");
      if (!member) throw new Error("Fritzi's active grant is missing before leave");
      ok(await ts.access.leaveApp(authority, wall), "receive the exact host's leave confirmation");
      const view = await ts.snapshot();
      equal(view.access.joinedApps, [], "leave removes Fritzi's local join");
      equal(view.friends.groups.some(group => group.friends.some(row => row.person.id === authority)), true,
        "leave preserves the friendship");
      const afterLeave = await admin.members.list({ includeRemoved: true });
      equal(afterLeave.find(row => row.id === member.id)?.status, "removed", "leave removes Fritzi's exact host grant");
      equal(afterLeave.filter(row => row.id !== member.id), beforeLeave.filter(row => row.id !== member.id),
        "leave leaves the other host grants unchanged");
      console.log("protected app leave passed");
      equal(access, "granted", "exact Rust authority confirms live access");
    } finally {
      await bot.close();
      await ts.close();
    }
  }, endpoints)).catch(error => failures.push(error));

  // do not spend the share fixture's inbound allowance on the separate app and bot exercise.
  const sharePeer = uiOnly ? undefined : await within("open isolated share peer", blankPage(url, "fritzi-share"));
  const directShares = sharePeer && await within("bidirectional direct shares", sharePeer.evaluate(async endpoints => {
    const { peer: ts, befriend, createRemotePeer, createHttpChannel, storedBrowserShare } = window.smoke;
    const channel = createHttpChannel(endpoints.nancy, endpoints.token);
    let bridgeOutput;
    const rust = createRemotePeer({ ...channel, async call(request) {
      const reply = await channel.call(request);
      if (request.method === "shares_send" && reply.ok) bridgeOutput = reply.value;
      return reply;
    } });
    const authority = (await rust.snapshot()).self.id;
    const requester = (await ts.snapshot()).self.id;
    try {
      await befriend(rust, "hello from the share fixture");
      const expiresAt = Date.now() + 5 * 60_000;
      async function send(peer, from, to, direction) {
        const draft = {
          recipients: [{ kind: "friend", peer: to }],
          appId: "wall", expiresAt,
          summary: { title: `smoke share ${direction}`, subtitle: "record swap", message: "a fixture, not an invite" },
          payloadRef: { target: "app", url: `wall://smoke/${direction}` },
        };
        const result = await peer.shares.send(draft);
        if (!result.ok) {
          const findings = async p => {
            const drops = (await p.snapshot()).findings.find(({ code }) => code === "reachability_dropped");
            if (!drops) return {};
            const { counts = {} } = JSON.parse(drops.detail);
            return Object.fromEntries(["hello", "relay_items", "unclassified"]
              .map(key => [key, Number.isSafeInteger(counts[key]) ? counts[key] : 0]));
          };
          const [senderDrops, receiverDrops] = await Promise.all([findings(peer), findings(peer === ts ? rust : ts)]);
          throw new Error(`${direction}: direct share refused (${result.reason}); sender drops ${JSON.stringify(senderDrops)}; receiver drops ${JSON.stringify(receiverDrops)}`);
        }
        return { from, to, draft, output: result.value };
      }
      const fromRust = await send(rust, authority, requester, "rust-to-browser");
      const browserRow = await storedBrowserShare(requester, fromRust.output.itemId);
      const fromBrowser = await send(ts, requester, authority, "browser-to-rust");
      return [{ ...fromRust, browserRow, bridgeOutput }, fromBrowser];
    } finally {
      await ts.close();
    }
  }, endpoints)).catch(error => failures.push(error));
  if (Array.isArray(directShares)) {
    try {
      assertDirectShares(directShares);
      console.log("bidirectional direct share and committed inbox rows passed");
    } catch (error) {
      failures.push(new Error(`direct share storage: ${error.message}`, { cause: error }));
    }
  }

  const irma = stopAfterShares ? undefined : await within("open Irma's browser peer", blankPage(url, "irma"));
  if (irma) await within("sealed chat and local history", irma.evaluate(async endpoints => {
    const { peer: ts, equal, ok, wait, befriend, createRemotePeer, createHttpChannel } = window.smoke;
    const rust = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
    const nancy = (await rust.snapshot()).self.id;
    const irma = (await ts.snapshot()).self.id;
    try {
      await befriend(rust, "hello from Irma");
      const chatWindow = Date.now();
      console.log("friendship passed");
      const nancyThread = ok(await rust.chat.open(irma), "Nancy's thread");
      const irmaThread = ok(await ts.chat.open(nancy), "Irma's thread");
      const history = async (peer, thread) => (await peer.chat.messages(thread).before(undefined, 100)).items;
      const message = async (peer, thread, id) => (await history(peer, thread)).find(row => row.id === id);
      const sent = () => wait("Nancy's chat outbox settled", async () => {
        const { items } = await rust.outbox.list({ kind: "chat-message", target: irma });
        return items.every(row => row.status === "delivered");
      });
      const first = ok(await rust.chat.send(nancyThread, { text: "sealed from Rust" }), "Nancy sends a sealed message");
      await wait("Irma sees Nancy's message", async () => {
        const row = await message(ts, irmaThread, first);
        return row?.author === nancy && row.text === "sealed from Rust";
      });
      await wait("acknowledge Nancy's message", async () =>
        (await message(rust, nancyThread, first))?.status === "delivered");
      const reply = ok(await ts.chat.send(irmaThread, { text: "sealed from TypeScript", replyTo: first }), "Irma replies");
      await wait("Nancy sees Irma's quoted reply", async () => {
        const row = await message(rust, nancyThread, reply);
        return row?.author === irma && row.text === "sealed from TypeScript" && row.reply?.to === first;
      });
      await wait("acknowledge Irma's reply", async () =>
        (await message(ts, irmaThread, reply))?.status === "delivered");
      console.log("bidirectional sealed chat passed");
      ok(await ts.chat.react(irmaThread, first, "heart", true), "react to Nancy's message");
      await wait("Nancy sees Irma's reaction", async () =>
        (await message(rust, nancyThread, first))?.reactions?.some(row =>
          row.key === "heart" && row.by.includes(irma)));
      await sent();
      // the seal, receipts and chat share the same one-minute inbound budget.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, chatWindow + 60_000 - Date.now())));
      ok(await rust.chat.edit(nancyThread, first, "Nancy's edited message"), "edit Nancy's message");
      await wait("Irma sees Nancy's edit", async () => {
        const row = await message(ts, irmaThread, first);
        return row?.edited && row.text === "Nancy's edited message";
      });
      await sent();
      ok(await rust.chat.remove(nancyThread, first), "delete Nancy's message");
      await wait("Irma sees Nancy's delete", async () => (await message(ts, irmaThread, first))?.deleted?.scope === "everyone");
      await sent();
      const irmaHistory = await history(ts, irmaThread);
      ok(await rust.chat.clear(nancyThread), "clear Nancy's history");
      equal((await history(rust, nancyThread)).filter(row => !row.deleted || row.text !== ""), [],
        "Nancy's cleared history contains only scrubbed tombstones");
      equal((await message(rust, nancyThread, reply))?.deleted?.scope, "me", "clearing is local");
      equal(await history(ts, irmaThread), irmaHistory, "Irma's history was unchanged");
      console.log("sealed reply, reaction, edit, delete and local clear passed");
    } finally {
      await ts.close();
    }
  }, endpoints)).catch(error => failures.push(error));
  if (failures.length) {
    for (const failure of failures) console.error(failure.message);
    throw new Error(`${failures.length} cross-runtime smoke phase(s) failed`);
  }
  assert.equal(children[0].child.exitCode, null, "Rust bridge exited during the smoke");
  console.log(uiOnly ? "cross-runtime ui smoke passed"
    : stopAfterShares ? "cross-runtime share smoke passed" : "cross-runtime smoke passed");
} finally {
  await browser?.close();
  await vite?.close();
  await Promise.all(children.map(async ({ child, closed }) => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  }));
  await relay?.close();
  await rm(data, { recursive: true, force: true });
}
