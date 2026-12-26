import type { PeerKey } from "../../../identity/index.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext } from "../context.js";

export function targets(ctx: CoreContext, identity: PeerKey): Promise<readonly PeerKey[]> {
  return ctx.devices?.active(identity) ?? Promise.resolve([identity]);
}

export async function dialDevice(ctx: CoreContext, identity: PeerKey, device: PeerKey): Promise<Stream | undefined> {
  const dialed = await ctx.options.transport.dial(device);
  if (dialed.ok) return dialed.stream;
  if (ctx.trace.active) ctx.trace.emit({ kind: "dial_failed", to: identity, reason: dialed.error.kind });
}

export async function dialIdentity(ctx: CoreContext, identity: PeerKey) {
  for (const device of await targets(ctx, identity)) {
    const stream = await dialDevice(ctx, identity, device);
    if (stream !== undefined) return { device, stream };
  }
}
