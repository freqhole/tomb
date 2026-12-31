import { describe, expect, it, vi } from "vitest";

import type { CoreContext } from "../context.js";
import { wireItem, unframe } from "../chat/seal.js";
import type { WireMessage } from "../relay/session.js";
import { cast } from "../../../testing/peer/cast.js";
import { createWireCarrier, type Greeted } from "./carrier.js";

function carrier(reply: (id: string) => WireMessage | undefined, relays: string[]) {
  const identity = cast.nancy.key;
  const device = cast.sluggo.key;
  const sealed = wireItem("haruspex:mls", "mls-1", device, null, new Uint8Array([1, 2, 3]));
  if (!sealed) throw new Error("could not frame sealed item");
  const item = unframe(sealed, 0);
  if (!item) throw new Error("could not read sealed item");
  const handOffItem = vi.fn(async () => relays);
  const greeted: Greeted = {
    send: async () => undefined,
    next: async () => reply(item.id),
    close: () => undefined,
  };
  const deliver = createWireCarrier(
    { relay: { handOffItem } } as unknown as CoreContext,
    async () => greeted,
  );
  return {
    deliver: () => deliver.deliver({ to: identity, device, out: 1, sealed }),
    handOffItem,
    id: item.id,
    device,
  };
}

describe("sealed wire carrier receipts", () => {
  it("does not call a closed direct stream a delivery", async () => {
    const test = carrier(() => undefined, []);

    expect(await test.deliver()).toEqual({ ok: false, reason: "no device or relay took the item" });
    expect(test.handOffItem).toHaveBeenCalledWith(expect.objectContaining({ target: test.device }));
  });

  it("requires the direct receipt to name this ciphertext", async () => {
    const test = carrier(() => ({ type: "haruspex:relay-taken", v: 1, ids: ["another-item"] }), ["garden"]);

    expect(await test.deliver()).toEqual({ ok: true, receipt: "held", heldBy: ["garden"] });
    expect(test.handOffItem).toHaveBeenCalledWith(expect.objectContaining({ target: test.device }));
  });

  it("accepts a direct receipt naming this ciphertext", async () => {
    const taken = carrier((id) => ({ type: "haruspex:relay-taken", v: 1, ids: [id] }), []);

    expect(await taken.deliver()).toEqual({ ok: true, receipt: "delivered" });
    expect(taken.handOffItem).not.toHaveBeenCalled();
  });
});
