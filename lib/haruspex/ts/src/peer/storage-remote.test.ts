import { describe, expect, it } from "vitest";
import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import { createRemotePeer } from "./remote.js";

const report = {
  totalBytes: 1300,
  kinds: [
    { kind: "profile", bytes: 1000 }, { kind: "chat", bytes: 300 }, { kind: "apps", bytes: 0 },
    { kind: "relay", bytes: 0 }, { kind: "backup", bytes: 0 }, { kind: "cache", bytes: 0 },
  ],
};

describe("remote storage report", () => {
  it("passes the bridge's stored bytes through unchanged", async () => {
    const methods: string[] = [];
    const remote = createRemotePeer(createLoopbackChannel(({ method }) => {
      methods.push(method);
      return { ok: true, value: report };
    }));

    expect(await remote.storage.report()).toEqual({ ok: true, value: report });
    expect(methods).toEqual(["storage_report"]);
  });

  it("names an unmeasured store and a bridge without the method, and rejects bad sizes", async () => {
    const reply = (code: string) => createRemotePeer(createLoopbackChannel(() => ({ ok: false, error: { code, message: "no" } })));
    expect(await reply("not_available").storage.report()).toEqual({ ok: false, reason: "not_available", detail: "no" });
    expect(await reply("unknown_method").storage.report()).toEqual({ ok: false, reason: "not_implemented", capability: "storage" });
    const negative = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: { ...report, totalBytes: -1 } })));
    expect(await negative.storage.report()).toMatchObject({ ok: false, reason: "failed" });
    const unknownKind = createRemotePeer(createLoopbackChannel(() => ({
      ok: true, value: { totalBytes: 1, kinds: [{ kind: "disk", bytes: 1 }] },
    })));
    expect(await unknownKind.storage.report()).toMatchObject({ ok: false, reason: "failed" });
  });
});
