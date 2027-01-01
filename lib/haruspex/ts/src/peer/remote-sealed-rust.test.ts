import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { afterEach, expect, it } from "vitest";
import { castKey } from "../testing/peer/cast.js";
import { createHttpChannel } from "../testing/peer/bridge-channel.js";
import { createRemotePeer } from "./remote.js";

const manifest = fileURLToPath(new URL("../../../rust/Cargo.toml", import.meta.url));
const enabled = process.env.HARUSPEX_LIVE_RUST_BRIDGE === "1";
const processes: ReturnType<typeof spawn>[] = [];
const closed = new WeakSet<ReturnType<typeof spawn>>();

async function startBridge(resourceAdmission = false) {
  const child = spawn("cargo", [
    "run", "--quiet", "--manifest-path", manifest, "--example", "remote-sealed-bridge",
    "--features", "test-utils,seal", ...(resourceAdmission ? ["--", "resource-admission"] : []),
  ], { stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  child.once("close", () => closed.add(child));
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  return new Promise<{
    nancy: string; sluggo: string; butch: string | null; token: string;
  }>((resolve, reject) => {
    const output = createInterface({ input: child.stdout });
    output.once("line", (line) => {
      try {
        resolve(z.object({
          nancy: z.string().url(), sluggo: z.string().url(),
          butch: z.string().url().nullable(), token: z.string(),
        }).parse(JSON.parse(line)));
      } catch (error) {
        reject(error);
      }
    });
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`Rust bridge exited (${code}): ${stderr}`)));
  });
}

async function scenario(
  endpoint: string,
  token: string,
  command: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const response = await fetch(`${endpoint}/scenario?token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command, args }),
  });
  if (!response.ok) throw new Error(`Rust scenario failed (${response.status}): ${await response.text()}`);
  return response.json();
}

afterEach(async () => {
  for (const child of processes.splice(0)) {
    if (closed.has(child)) continue;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  }
});

it.skipIf(!enabled)("reaches ready through the TypeScript remote after a live sealed Rust exchange", async () => {
  const endpoints = await startBridge();
  const nancy = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
  const sluggo = createRemotePeer(createHttpChannel(endpoints.sluggo, endpoints.token));
  const sluggoKey = castKey("sluggo");

  const requested = await nancy.addFriend(sluggoKey);
  expect(requested).toMatchObject({ ok: true });
  await expect.poll(async () => (await sluggo.snapshot()).requests.incoming
    .find(({ person }) => person.id === castKey("nancy"))?.id).toBeDefined();
  const request = (await sluggo.snapshot()).requests.incoming
    .find(({ person }) => person.id === castKey("nancy"));
  if (!request) throw new Error("Rust bridge did not deliver the friend request");
  expect(await sluggo.respondToRequest(request.id, "accept")).toMatchObject({ ok: true });

  const opened = await nancy.chat.open(sluggoKey);
  if (!opened.ok) throw new Error(`could not open sealed thread: ${opened.detail}`);
  const sent = await nancy.chat.send(opened.value, { text: "sealed over the Rust bridge" });
  if (!sent.ok) throw new Error(`could not send sealed message: ${sent.detail}`);
  await expect.poll(async () => {
    const [left, right, sentThreads, receivedThreads] = await Promise.all([
      nancy.snapshot(), sluggo.snapshot(), nancy.chat.threads(), sluggo.chat.threads(),
    ]);
    const leftState = left.chat.sealed.find(({ peer }) => peer === sluggoKey)?.state;
    const rightState = right.chat.sealed.find(({ peer }) => peer === castKey("nancy"))?.state;
    const messageTexts = (threads: typeof sentThreads) =>
      threads.flatMap(({ lastMessage }) => lastMessage ? [lastMessage.text] : []);
    return {
      leftState, rightState,
      sent: messageTexts(sentThreads),
      received: messageTexts(receivedThreads),
    };
  }, { timeout: 30_000 }).toMatchObject({
    leftState: "ready", rightState: "ready",
    sent: ["sealed over the Rust bridge"], received: ["sealed over the Rust bridge"],
  });
}, 300_000);

it.skipIf(!enabled)("admits TypeScript remote resource knocks through the real Rust authority", async () => {
  const endpoints = await startBridge(true);
  if (!endpoints.butch) throw new Error("resource fixture bridge did not start Butch");
  const nancy = createRemotePeer(createHttpChannel(endpoints.nancy, endpoints.token));
  const butch = createRemotePeer(createHttpChannel(endpoints.butch, endpoints.token));
  const resourceScope = (resourceId: string) => ({
    kind: "resource" as const, resourceId, requestedRole: "viewer" as const,
  });

  const probe = z.object({ probe: z.object({ replies: z.number() }) });
  const publicProbe = probe.parse(await scenario(endpoints.sluggo, endpoints.token, "probeKnock", {
    to: "nancy", app: "public-wall", wireId: "ts-public",
    scope: resourceScope("public-wall"),
  }));
  const friendsProbe = probe.parse(await scenario(endpoints.sluggo, endpoints.token, "probeKnock", {
    to: "nancy", app: "friends-wall", wireId: "ts-friends",
    scope: resourceScope("friends-wall"),
  }));
  const blockedProbe = probe.parse(await scenario(endpoints.butch, endpoints.token, "probeKnock", {
    to: "nancy", app: "blocked-wall", wireId: "ts-blocked",
    scope: resourceScope("blocked-wall"),
  }));
  expect(publicProbe.probe.replies).toBe(1);
  expect(friendsProbe.probe.replies).toBe(0);
  expect(blockedProbe.probe.replies).toBe(0);

  const butchKey = castKey("butch");
  expect(await nancy.addFriend(butchKey)).toMatchObject({ ok: true });
  await expect.poll(async () => (await butch.snapshot()).requests.incoming
    .find(({ person }) => person.id === castKey("nancy"))?.id).toBeDefined();
  const friendRequest = (await butch.snapshot()).requests.incoming
    .find(({ person }) => person.id === castKey("nancy"));
  if (!friendRequest) throw new Error("Rust bridge did not deliver the friend request");
  expect(await butch.respondToRequest(friendRequest.id, "accept")).toMatchObject({ ok: true });

  expect(await butch.access.knockForApp(
    "blocked-wall", castKey("nancy"), resourceScope("blocked-wall"),
  )).toMatchObject({ ok: false, reason: "unreachable" });
  const admitted = await butch.access.knockForApp(
    "public-wall", castKey("nancy"), resourceScope("public-wall"),
  );
  expect(admitted).toMatchObject({ ok: true });
  await expect.poll(async () => {
    const snapshot = await nancy.snapshot();
    if (!snapshot.access) throw new Error("Rust bridge omitted access state");
    return snapshot.access.knocksIn.find((row) =>
      row.nodeId === butchKey && row.scope.kind === "resource" && row.scope.resourceId === "public-wall")?.id;
  }).toBeDefined();
  const snapshot = await nancy.snapshot();
  if (!snapshot.access) throw new Error("Rust bridge omitted access state");
  const incoming = snapshot.access.knocksIn.find((row) =>
    row.nodeId === butchKey && row.scope.kind === "resource" && row.scope.resourceId === "public-wall");
  if (!incoming) throw new Error("Rust authority did not store the TypeScript app-qualified knock");
  expect(await nancy.access.respondToKnock(incoming.id, "accept", { role: "member" }))
    .toMatchObject({ ok: true });

  const roles = z.object({
    access: z.object({
      resourceRoles: z.record(z.string(), z.record(z.string(), z.string())),
    }),
  }).parse(await scenario(endpoints.nancy, endpoints.token, "view"));
  expect(roles.access.resourceRoles["public-wall"]?.butch).toBe("member");
}, 300_000);
