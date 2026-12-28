import { describe, expect, it } from "vitest";
import { castKey } from "../testing/peer/cast.js";
import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import { createRemotePeer } from "./remote.js";

describe("remote backup usage", () => {
  it("preserves per-hub and per-dataset usage without inventing an allowance", async () => {
    const hub = castKey("rollo");
    const remote = createRemotePeer(createLoopbackChannel(({ method }) => ({
      ok: true,
      value: method === "backup_usage" ? {
        hubs: [{
          hub, used: 1200, bundleCap: 4096,
          datasets: [{ name: "friends", bytes: 400 }, { name: "profile", bytes: 800 }],
        }],
      } : null,
    })));

    expect(await remote.backup.usage()).toEqual({
      ok: true,
      value: {
        hubs: [{
          hub, used: 1200, bundleCap: 4096,
          datasets: [{ name: "friends", bytes: 400 }, { name: "profile", bytes: 800 }],
        }],
      },
    });
  });

  it("rejects malformed peer keys in the bridge response", async () => {
    const remote = createRemotePeer(createLoopbackChannel(() => ({
      ok: true,
      value: { hubs: [{ hub: "not-a-peer-key", used: 0, datasets: [] }] },
    })));

    expect(await remote.backup.usage()).toMatchObject({ ok: false, reason: "failed" });
  });
});
