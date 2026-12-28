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

afterEach(async () => {
  for (const child of processes.splice(0)) {
    if (closed.has(child)) continue;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  }
});

it.skipIf(!enabled)("reaches ready through the TypeScript remote after a live sealed Rust exchange", async () => {
  const child = spawn("cargo", [
    "run", "--quiet", "--manifest-path", manifest, "--example", "remote-sealed-bridge",
    "--features", "test-utils,seal",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  child.once("close", () => closed.add(child));
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  const ready = new Promise<{ nancy: string; sluggo: string; token: string }>((resolve, reject) => {
    const output = createInterface({ input: child.stdout });
    output.once("line", (line) => {
      try {
        resolve(z.object({ nancy: z.string().url(), sluggo: z.string().url(), token: z.string() }).parse(JSON.parse(line)));
      } catch (error) {
        reject(error);
      }
    });
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`Rust bridge exited (${code}): ${stderr}`)));
  });
  const endpoints = await ready;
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
