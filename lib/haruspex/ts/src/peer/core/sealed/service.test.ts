import { describe, expect, it, vi } from "vitest";

import type { PeerKey } from "../../../identity/index.js";
import { cast } from "../../../testing/peer/cast.js";
import type { CoreContext } from "../context.js";
import { createSealed } from "./service.js";

describe("sealed ticket sync", () => {
  it.each([false, true])("coalesces overlapping syncs and retains device changes: %s", async (changed) => {
    let devices: PeerKey[] = [cast.nancy.key];
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const active = vi.fn(async () => [...devices]);
    const learn = vi.fn(async () => {
      if (learn.mock.calls.length === 1) await waiting;
      return { chats: [], carry: [] };
    });
    const ctx = {
      key: cast.nancy.key,
      clock: { now: () => 0 },
      devices: { active },
      options: {
        signer: { key: cast.nancy.key },
        transport: { self: cast.nancy.key },
        chat: { seal: { learn, lacking: async () => [] } },
      },
    } as unknown as CoreContext;
    const sealed = createSealed(ctx, async () => true, async () => undefined);
    if (!sealed) throw new Error("expected sealed service");

    const first = sealed.sync(cast.nancy.key);
    await vi.waitFor(() => expect(learn).toHaveBeenCalledTimes(1));
    if (changed) devices = [cast.nancy.key, cast.sluggo.key];
    const second = sealed.sync(cast.nancy.key);
    await vi.waitFor(() => expect(active).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([first, second]);

    expect(learn).toHaveBeenCalledTimes(changed ? 2 : 1);
    if (changed) expect(learn).toHaveBeenLastCalledWith(cast.nancy.key, devices, [], 0);
  });
});
