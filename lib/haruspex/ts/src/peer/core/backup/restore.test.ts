import { describe, expect, it } from "vitest";
import { deriveDeviceSet } from "../../../devices/replay/index.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { castDeviceSigner, castKey } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { createBootstrapTestPorts } from "../../../testing/bootstrap/ports.js";
import type { LocalPeer } from "../../api.js";
import { createBootstrap, type Bootstrap } from "../../bootstrap/bootstrap.js";
import { CHAT_CONTENT_TYPE } from "../../chat.js";
import { MESSAGE_KIND, putMessage, putThread } from "../chat/records.js";
import { createPeerCoreStore } from "../ids.js";
import { importChat, openBackup, previewBackup, recoverFromBackup, RestoreRefused, type Recovered } from "./restore.js";
import type { FileConversation } from "./schema.js";

const nancy = castKey("nancy");

function world() {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const device = (address: "nancy" | `nancy.${string}`) =>
    createBootstrap(createBootstrapTestPorts(address, { clock, network }).ports);
  return { clock, device };
}

async function ready(bootstrap: Bootstrap) {
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error(`not ready: ${state.phase}`);
  return state.peer as LocalPeer;
}

async function exported(scope: "small" | "full" = "full") {
  const { clock, device } = world();
  const phone = device("nancy");
  await phone.open();
  expect(await phone.createIdentity({ name: "nancy", bio: "hello", accent: 3 })).toEqual({ ok: true });
  const peer = await ready(phone);
  const file = await peer.backup.exportFile(scope);
  if (!file.ok) throw new Error(`export failed: ${file.detail}`);
  return { clock, device, peer, file: file.value, code: file.value.recoveryCode! };
}

describe("backup file export and restore", () => {
  it("arms a code once, then restores the identity on a fresh device with a new key", async () => {
    const { device, peer, file, code } = await exported();
    expect(code).toEqual(expect.any(String));
    expect(await peer.backup.recoveryCode()).toMatchObject({ ok: true, value: { state: "armed", stale: false } });
    const again = await peer.backup.exportFile("small");
    expect(again).toMatchObject({ ok: true, value: { recoveryCode: null, scope: "small" } });

    const laptop = device("nancy.laptop");
    await laptop.open();
    expect(await laptop.previewRestore(file.bytes, code)).toMatchObject({
      ok: true, value: { identity: nancy, name: "nancy", scope: "full", used: false },
    });
    expect(await laptop.restoreFile(file.bytes, code, { cosmetics: true })).toMatchObject({
      ok: true, value: { scope: "full", threads: 0, messages: 0, skipped: [] },
    });
    const restored = await ready(laptop);
    expect(restored.key).toBe(nancy);
    expect((await restored.snapshot()).devices.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: nancy, status: "active", isCurrent: false }),
      expect.objectContaining({ key: castDeviceSigner("nancy", "laptop").key, status: "active", isCurrent: true }),
    ]));
    expect(await laptop.restoreFile(file.bytes, code)).toEqual({ ok: false, reason: "identity_exists" });
    const profile = await restored.profile.get();
    expect(profile).toMatchObject({ name: "nancy", bio: "hello", accent: 3 });
    expect(await restored.backup.recoveryCode()).toMatchObject({ ok: true, value: { state: "used" } });
    await restored.close();
    await peer.close();
  });

  it("refuses a wrong code without writing anything, so another try can follow", async () => {
    const { device, peer, file } = await exported("small");
    const laptop = device("nancy.laptop");
    await laptop.open();
    const wrong = await laptop.restoreFile(file.bytes, "A".repeat(52));
    expect(wrong).toMatchObject({ ok: false, reason: "restore_refused" });
    expect(laptop.state()).toEqual({ phase: "empty" });
    expect(await laptop.restoreFile(new Uint8Array([1, 2, 3]), "not a code")).toMatchObject({
      ok: false, reason: "restore_refused",
    });
    await peer.close();
  });

  it("refuses a revoked code, and a new code after revoking works", async () => {
    const { device, peer, file, code } = await exported("small");
    expect(await peer.backup.revokeRecoveryCode()).toMatchObject({ ok: true, value: { state: "removed" } });
    const next = await peer.backup.exportFile("small");
    if (!next.ok) throw new Error(next.detail);
    const fresh = next.value.recoveryCode!;
    expect(fresh).toEqual(expect.any(String));
    const laptop = device("nancy.laptop");
    await laptop.open();
    expect(await laptop.previewRestore(file.bytes, fresh)).toMatchObject({
      ok: false, reason: "restore_refused", refusal: "code_invalid",
    });
    // the old key over a history that holds its revocation.
    const before = await openBackup(file.bytes, code);
    const after = await openBackup(next.value.bytes, fresh);
    const revoked = { ...after, payload: { ...after.payload, backup_key: before.payload.backup_key }, code: before.code };
    await expect(previewBackup(revoked)).rejects.toMatchObject({ refusal: "no_longer_works" });
    await expect(recoverFromBackup(revoked, castDeviceSigner("nancy", "spare"), 1 as UnixMillis))
      .rejects.toMatchObject({ refusal: "no_longer_works" });
    expect(await laptop.restoreFile(next.value.bytes, fresh)).toMatchObject({ ok: true });
    await (await ready(laptop)).close();
    await peer.close();
  });

  it("lets a used code recover again, and only the lowest recovery stands", async () => {
    const { peer, file, code } = await exported("small");
    const open = () => openBackup(file.bytes, code);
    const one = castDeviceSigner("nancy", "one");
    const two = castDeviceSigner("nancy", "two");
    const first = await recoverFromBackup(await open(), one, 2 as UnixMillis);
    const second = await recoverFromBackup(await open(), two, 3 as UnixMillis);
    const winner = first.recovery.id < second.recovery.id ? one : two;
    const history = [...first.ops, second.recovery].sort((a, b) => a.id < b.id ? -1 : 1);
    const set = await deriveDeviceSet(nancy, history);
    expect(set.devices.filter(({ status }) => status === "active").map(({ key }) => key)).not.toContain(
      winner === one ? two.key : one.key);
    expect(set.devices.find(({ key }) => key === winner.key)?.status).toBe("active");
    const opened = await open();
    const both = { ...opened, payload: { ...opened.payload, device_ops: history } };
    expect(await previewBackup(both)).toMatchObject({ used: true });
    const three = castDeviceSigner("nancy", "three");
    const third = await recoverFromBackup(both, three, 4 as UnixMillis).catch((error: unknown) => error);
    const lowest = [first.recovery.id, second.recovery.id].sort()[0];
    if (third instanceof RestoreRefused) expect(third.refusal).toBe("already_used");
    else expect((third as Recovered).recovery.id < lowest).toBe(true);
    await peer.close();
  });
});

describe("history import", () => {
  const conversation = (threadId: string, ids: string[]): FileConversation => ({
    thread: { threadId, members: [nancy, castKey("sluggo")], createdAt: 1 },
    messages: ids.map((id, at) => ({
      id, threadId, author: nancy, sentAt: 10 + at, text: `hi ${id}`, contentType: CHAT_CONTENT_TYPE,
    })),
  });

  it("fills empty conversations only, never merging, and repeats without duplicates", async () => {
    const store = createPeerCoreStore(nancy);
    const tx = await store.begin();
    await putThread(tx, { threadId: "busy", members: [nancy, castKey("sluggo")], createdAt: 1 });
    await putMessage(tx, { nonce: "own", message: {
      id: "own", threadId: "busy", author: nancy, sentAt: 5, text: "mine", contentType: CHAT_CONTENT_TYPE,
    } });
    await putThread(tx, { threadId: "quiet", members: [nancy, castKey("sluggo")], createdAt: 1 });
    await tx.commit();

    const chat = [conversation("absent", ["a1", "a2"]), conversation("busy", ["b1"]), conversation("quiet", ["q1"]),
      { ...conversation("strangers", ["s1"]), thread: { threadId: "strangers", members: [castKey("sluggo")], createdAt: 1 } }];
    expect(await importChat(store, nancy, chat)).toEqual({ threads: 2, messages: 3, skipped: ["busy", "strangers"] });
    expect(await importChat(store, nancy, chat)).toEqual({ threads: 0, messages: 0, skipped: ["absent", "busy", "quiet", "strangers"] });

    const read = await store.begin();
    const ids = async (thread: string) => (await read.pageOrdered(MESSAGE_KIND, thread, { limit: 10 })).map(({ id }) => id).sort();
    expect(await ids("busy")).toEqual(["own"]);
    expect(await ids("absent")).toEqual(["a1", "a2"]);
    expect(await ids("quiet")).toEqual(["q1"]);
    await read.rollback();
  });
});
