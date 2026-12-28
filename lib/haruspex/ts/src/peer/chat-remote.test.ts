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
