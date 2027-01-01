// checks the shared restore vectors in rust/fixtures/backup/restore.json; the Rust twin reads the
// same file. set PRINT_RESTORE_FIXTURE=1 to print what this runtime computes for each case.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceOp } from "../../../devices/ops.js";
import { deriveDeviceSet } from "../../../devices/replay/index.js";
import { createAddBackupKey, createIdentityRetired, createRecoverKey, createRemoveKey } from "../../../devices/statement.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { hexDecode } from "../../../identity/foundation/hex.js";
import type { PeerKey } from "../../../identity/index.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { CHAT_CONTENT_TYPE } from "../../chat.js";
import { MESSAGE_KIND, putMessage, putThread } from "../chat/records.js";
import { createPeerCoreStore } from "../ids.js";
import { importChat, openBackup, recoverFromBackup, restoreRefusal, type OpenedBackup } from "./restore.js";
import type { FileConversation } from "./schema.js";

type Json = any;
const read = (name: string): Json =>
  JSON.parse(readFileSync(new URL(`../../../../../rust/fixtures/backup/${name}.json`, import.meta.url), "utf8"));
const files = read("files");
const vectors = read("restore");
const print = process.env.PRINT_RESTORE_FIXTURE === "1";

const signers = new Map<string, ReturnType<typeof ed25519Signer>>([
  ...Object.entries(vectors.keys as Record<string, number>).map(([name, byte]) =>
    [name, ed25519Signer(new Uint8Array(32).fill(byte))] as const),
  ["backup", ed25519Signer(Uint8Array.from(hexDecode(files.arm.expected.seed)!))],
]);
const signer = (name: string) => signers.get(name) ?? (() => { throw new Error(`unknown key ${name}`); })();
const nameOf = (key: PeerKey) => [...signers].find(([, { key: known }]) => known === key)?.[0] ?? key;
const sealed = (scope: string) => files.seal.find(({ name }: Json) => name === scope).expected.file as string;
const encode = (text: string) => new TextEncoder().encode(text);

/** the files.json mutation steps, for top-level and nested string fields. */
function mutate(file: string, steps: readonly Json[] = []): string {
  const outer = JSON.parse(file);
  for (const { op, pointer, index } of steps) {
    if (op !== "flip_byte") throw new Error(`unknown mutation ${op}`);
    const path = pointer.split("/").slice(1);
    const parent = path.slice(0, -1).reduce((node: Json, part: string) => node[part], outer);
    const bytes = fromBase64url(parent[path.at(-1)])!;
    bytes[index] ^= 0x01;
    parent[path.at(-1)] = base64url(bytes);
  }
  return JSON.stringify(outer);
}

/** signs each recipe over the history so far; `deps: "file"` uses only the file's heads. */
async function extend(identity: PeerKey, history: DeviceOp[], recipes: readonly Json[]): Promise<DeviceOp[]> {
  const fileHeads = (await deriveDeviceSet(identity, history)).heads;
  const ops = [...history];
  for (const recipe of recipes) {
    const deps = recipe.deps === "file" ? fileHeads : (await deriveDeviceSet(identity, ops)).heads;
    const at = recipe.at as UnixMillis;
    const by = signer(recipe.by);
    ops.push(recipe.kind === "remove_key" ? await createRemoveKey(identity, by, signer(recipe.key).key, deps, at)
      : recipe.kind === "identity_retired" ? await createIdentityRetired(identity, by, deps, at)
        : recipe.kind === "add_backup_key" ? await createAddBackupKey(identity, by, signer(recipe.key), deps, at)
          : await createRecoverKey(identity, by, signer(recipe.key), deps, at));
  }
  return ops;
}

async function summary(identity: PeerKey, ops: readonly DeviceOp[]) {
  const set = await deriveDeviceSet(identity, ops);
  return {
    devices: Object.fromEntries(set.devices.map(({ key, status, reason }) =>
      [nameOf(key), reason ? `${status}/${reason}` : status])),
    backup: Object.fromEntries((set.backup ?? []).map(({ key, status, recovered }) =>
      [nameOf(key), recovered ? `used:${nameOf(recovered)}` : status])),
  };
}

describe("shared restore vectors", () => {
  it.each(vectors.recover as Json[])("$name", async (testCase: Json) => {
    let actual: Json;
    let opened: OpenedBackup | undefined;
    try {
      opened = await openBackup(encode(mutate(sealed(testCase.file), testCase.mutation)), testCase.code ?? files.arm.expected.code);
      const { payload } = opened;
      const history = await extend(payload.identity, [...payload.device_ops as DeviceOp[]], testCase.ops ?? []);
      const staged = { ...opened, payload: { ...payload, device_ops: history } };
      if (testCase.recover === undefined) {
        actual = await summary(payload.identity, history);
      } else {
        const { fresh, at } = testCase.recover;
        const recovered = await recoverFromBackup(staged, signer(fresh), at as UnixMillis);
        actual = { op: recovered.recovery.id, ...await summary(payload.identity, recovered.ops) };
      }
    } catch (error) {
      const refused = restoreRefusal(error);
      if (!refused) throw error;
      actual = { refusal: refused.refusal };
    } finally {
      opened?.code.fill(0);
    }
    if (print) console.log(testCase.name, JSON.stringify(actual));
    expect(actual).toEqual(testCase.expected);
  });

  it.each(vectors.import as Json[])("import $name", async (testCase: Json) => {
    const chat: FileConversation[] = files.seal.find(({ name }: Json) => name === "full").plaintext.chat;
    const me = signer(testCase.me ?? "a").key;
    const store = createPeerCoreStore(me);
    const tx = await store.begin();
    for (const local of testCase.local ?? []) {
      await putThread(tx, { threadId: local.thread, members: local.members.map((name: string) => signer(name).key), createdAt: 1 });
      for (const id of local.messages ?? []) {
        await putMessage(tx, { nonce: id, message: {
          id, threadId: local.thread, author: me, sentAt: 5, text: id, contentType: CHAT_CONTENT_TYPE,
        } });
      }
    }
    await tx.commit();
    const results = [];
    for (let run = 0; run < (testCase.runs ?? 1); run++) results.push(await importChat(store, me, chat));
    const check = await store.begin();
    const held = Object.fromEntries(await Promise.all(chat.map(async ({ thread: { threadId } }) =>
      [threadId, (await check.pageOrdered(MESSAGE_KIND, threadId, { limit: 100 })).map(({ id }) => id).sort()])));
    await check.rollback();
    const actual = { results, held };
    if (print) console.log(testCase.name, JSON.stringify(actual));
    expect(actual).toEqual(testCase.expected);
  });
});
