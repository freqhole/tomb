import { expect, it, vi } from "vitest";
import { cast } from "../testing/peer/cast.js";
import { createRemoteChat } from "./chat-remote.js";

it("forwards replies and reactions and projects bridge changes", async () => {
  const call = vi.fn(async (request: { method: string; params: Readonly<Record<string, unknown>> }) => ({
    ok: true as const, value: request.method === "chat_send" ? "reply-id" : request.method === "chat_messages"
      ? { items: [{ id: "m", threadId: "t", author: cast.nancy.key, sentAt: 1, text: "reply",
        contentType: "haruspex:chat", reply: { to: "p", state: "missing", quote: "untrusted" },
        reactions: [{ key: "like", by: [cast.sluggo.key] }] }] } : null,
  }));
  let eventListener: (event: { type: string; item?: unknown }) => void = () => undefined;
  const chat = createRemoteChat({ call, onEvent(listener) { eventListener = listener; return () => undefined; } }, () => undefined);
  expect(await chat.send("t", { text: "reply", replyTo: "p" })).toEqual({ ok: true, value: "reply-id" });
  expect(call).toHaveBeenCalledWith({ method: "chat_send", params: { thread: "t", text: "reply", replyTo: "p" } });
  expect(await chat.react("t", "m", "like", true)).toEqual({ ok: true });
  expect(call).toHaveBeenCalledWith({ method: "chat_react", params: { thread: "t", message: "m", key: "like", on: true } });
  expect((await chat.messages("t").before(undefined, 20)).items[0]).toMatchObject({
    reply: { to: "p", state: "missing", quote: "untrusted" }, reactions: [{ key: "like", by: [cast.sluggo.key] }],
  });
  const listener = vi.fn();
  chat.subscribe(listener);
  eventListener({ type: "chat.changed", item: { thread: "t", message: "m" } });
  expect(listener).toHaveBeenCalledWith({ type: "chat.changed", thread: "t", message: "m" });
  const count = call.mock.calls.length;
  expect(await chat.send("t", { text: "x", ext: { app: {} } })).toMatchObject({ ok: false, reason: "unavailable" });
  expect(call).toHaveBeenCalledTimes(count);
});

it("uses the Rust edit, local scrub, and receipt contracts over the bridge", async () => {
  const base = { id: "m", threadId: "t", author: cast.nancy.key, sentAt: 1, contentType: "haruspex:chat" };
  const edited = { ...base, text: "edited", edited: { at: 4, count: 1 }, status: "read" };
  const cleared = { ...base, text: "", deleted: { at: 5, scope: "me" } };
  let message: typeof edited | typeof cleared = edited;
  const call = vi.fn(async ({ method, params }: { method: string; params: Readonly<Record<string, unknown>> }) => {
    if (method === "chat_messages") return { ok: true as const, value: { items: [message] } };
    if (method === "chat_edit" && params.text === "cap") {
      return { ok: false as const, error: { code: "limit_reached", message: "chat message reached the edit revision limit" } };
    }
    if (method === "chat_clear") message = cleared;
    return { ok: true as const, value: null };
  });
  let emit!: (event: { type: string; item: unknown }) => void;
  const chat = createRemoteChat({ call, onEvent(listener) { emit = listener; return () => undefined; } }, () => undefined);
  const listener = vi.fn();
  chat.subscribe(listener);
  const upTo = { at: 1, id: "m" };
  expect(await chat.edit("t", "m", "edited")).toEqual({ ok: true });
  expect(await chat.remove("t", "m")).toEqual({ ok: true });
  expect(await chat.hide("t", "m")).toEqual({ ok: true });
  expect(await chat.markRead("t", upTo)).toEqual({ ok: true });
  expect((await chat.messages("t").before(undefined, 1)).items).toEqual([edited]);
  expect(await chat.clear("t")).toEqual({ ok: true });
  expect((await chat.messages("t").before(undefined, 1)).items).toEqual([cleared]);
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "chat_edit", params: { thread: "t", message: "m", text: "edited" } },
    { method: "chat_remove", params: { thread: "t", message: "m" } },
    { method: "chat_hide", params: { thread: "t", message: "m" } },
    { method: "chat_mark_read", params: { thread: "t", upTo } },
    { method: "chat_messages", params: { thread: "t", limit: 1 } },
    { method: "chat_clear", params: { thread: "t" } },
    { method: "chat_messages", params: { thread: "t", limit: 1 } },
  ]);
  expect(await chat.edit("t", "m", "cap"))
    .toEqual({ ok: false, reason: "limit_reached", detail: "chat message reached the edit revision limit" });
  emit({ type: "chat.status", item: { thread: "t", message: "m", status: "read" } });
  emit({ type: "chat.changed", item: { thread: "t", message: "m" } });
  expect(listener.mock.calls).toEqual([
    [{ type: "chat.status", thread: "t", message: "m", status: "read" }],
    [{ type: "chat.changed", thread: "t", message: "m" }],
  ]);
});
