import { describe, expect, it } from "vitest";
import { castKey } from "../testing/peer/cast.js";
import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import { createRemotePeer } from "./remote.js";

describe("remote backup copies", () => {
  it("preserves each app's copy as the bridge reports it", async () => {
    const hub = castKey("rollo");
    const copies = {
      copies: [{ app: "garden", hub, state: "saved", savedAt: 1200, reason: null }],
      codeStale: false,
    };
    const remote = createRemotePeer(createLoopbackChannel(({ method }) => ({
      ok: true,
      value: method === "backup_copies" ? copies : null,
    })));

    expect(await remote.backup.copies()).toEqual({ ok: true, value: copies });
  });

  it("rejects malformed peer keys in the bridge response", async () => {
    const remote = createRemotePeer(createLoopbackChannel(() => ({
      ok: true,
      value: { copies: [{ app: "garden", hub: "not-a-peer-key", state: "off", savedAt: null, reason: null }], codeStale: false },
    })));

    expect(await remote.backup.copies()).toMatchObject({ ok: false, reason: "failed" });
  });
});
