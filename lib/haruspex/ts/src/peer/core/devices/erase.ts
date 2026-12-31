import { DEVICE_OPS_KINDS, DEVICE_OPS_VERSION } from "../../../devices/messages.js";
import type { DeviceOp } from "../../../devices/ops.js";
import type { PeerKey } from "../../../identity/index.js";
import { encodeMessageWithRegistry } from "../../../protocol/codec.js";
import { forgetProofBytes } from "../../../relay/id.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import type { EraseNotice, EraseOutcome, EraseRecipient } from "../../api.js";
import type { CoreContext } from "../context.js";
import { openSession } from "../relay/session.js";
import { dialIdentity } from "./dial.js";
import { isFriend } from "./directory.js";

/** how long the final announcement may take; recipients are tried together within it. */
export const ERASE_WINDOW_MS = 10_000;

/** the recipients of this device's last history: own siblings, relays in use, then live friends. */
export async function eraseRecipients(ctx: CoreContext): Promise<[PeerKey, EraseRecipient][]> {
  const me = ctx.options.transport.self;
  const found = new Map<PeerKey, EraseRecipient>();
  const add = (peer: PeerKey, to: EraseRecipient) => {
    if (peer !== me && !found.has(peer)) found.set(peer, to);
  };
  for (const key of await ctx.devices?.active(ctx.key) ?? []) add(key, "device");
  if (ctx.options.relay) {
    const apps = await ctx.inbox.listApps();
    if (apps.ok) for (const app of apps.value) {
      if (app.relay?.provides === true && (ctx.relayUse[app.app] ?? "use") === "use") {
        add(app.relay.key, "relay");
      }
    }
  }
  for (const edge of (await ctx.read()).edges) {
    if (edge.peer_key && edge.deleted_at == null && isFriend(edge.status)) add(edge.peer_key, "friend");
  }
  return [...found];
}

/** asks `relay` to forget this device; true once it answers removed. */
async function forgetAt(ctx: CoreContext, relay: PeerKey): Promise<boolean> {
  const { signer } = ctx.options;
  const session = await openSession(ctx, relay).catch(() => "unreachable" as const);
  if (typeof session === "string") return false;
  try {
    if (session.version < 2) return false;
    const sig = await signer.sign(forgetProofBytes({ relay, device: signer.key }));
    await session.send({ type: "haruspex:relay-forget", v: 2, device: signer.key, sig });
    return (await session.reply())?.type === "haruspex:relay-removed";
  } catch {
    return false;
  } finally {
    session.close();
  }
}

/**
 * asks every relay among `targets` to forget this device; the ones that answered. call before
 * the removal: a relay hub that learns of it, from here or from a sibling, no longer serves
 * this device.
 */
export async function forgetRelays(
  ctx: CoreContext, targets: readonly [PeerKey, EraseRecipient][],
): Promise<Set<PeerKey>> {
  const forgot = new Set<PeerKey>();
  for (const [peer, to] of targets) {
    if (to === "relay" && await forgetAt(ctx, peer)) forgot.add(peer);
  }
  return forgot;
}

/**
 * sends the signed removal or retirement history to every recipient at once and stops
 * waiting when the window closes. call after the removal. `sent` means the frame left this
 * device, and for a relay also that it is in `forgotten`.
 */
export async function announceErase(
  ctx: CoreContext,
  targets: readonly [PeerKey, EraseRecipient][],
  ops: readonly DeviceOp[],
  forgotten: ReadonlySet<PeerKey>,
  progress?: (notice: EraseNotice) => void,
): Promise<EraseNotice[]> {
  let expired = false;
  const closing = new Set<() => void>();
  const watch = (close: () => void) => {
    if (expired) close();
    else closing.add(close);
    return () => { closing.delete(close); };
  };
  const outcomes: (EraseNotice | undefined)[] = targets.map(() => undefined);
  const settle = (index: number, outcome: EraseOutcome) => {
    if (outcomes[index] !== undefined) return;
    const [peer, to] = targets[index]!;
    outcomes[index] = { peer, to, outcome };
    try {
      progress?.(outcomes[index]);
    } catch (error) {
      ctx.emergent("erase_progress_failed", String(error));
    }
  };
  let frame: ReturnType<typeof encodeMessageWithRegistry> | undefined;
  try {
    frame = encodeMessageWithRegistry({
      kind: "core", message: { type: "haruspex:device-ops", v: DEVICE_OPS_VERSION, identity: ctx.key, ops },
    }, DEVICE_OPS_KINDS);
  } catch (error) {
    ctx.emergent("device_ops_send_failed", String(error));
  }
  const send = async (index: number) => {
    const [peer, to] = targets[index]!;
    const forgot = to !== "relay" || forgotten.has(peer);
    if (expired) return;
    if (frame === undefined) return settle(index, "failed");
    let stream;
    if (to === "device") {
      const dialed = await ctx.dial(peer);
      if (dialed.ok) stream = dialed.stream;
    } else stream = (await dialIdentity(ctx, peer))?.stream;
    if (stream === undefined) return settle(index, "unreachable");
    const active = stream;
    const done = watch(() => active.close());
    try {
      if (expired) return;
      await stream.send(frame);
      settle(index, forgot ? "sent" : "failed");
    } catch {
      settle(index, "failed");
    } finally {
      done();
      stream.close();
    }
  };
  let cancel = () => undefined as void;
  const window = new Promise<void>((resolve) => {
    cancel = ctx.clock.schedule(UnixMillisSchema.parse(ctx.clock.now() + ERASE_WINDOW_MS), resolve);
  });
  const sends = targets.map((_, index) => send(index).catch(() => settle(index, "failed")));
  await Promise.race([Promise.all(sends), window]);
  expired = true;
  for (const close of closing) close();
  cancel();
  targets.forEach((_, index) => settle(index, "timed_out"));
  return outcomes as EraseNotice[];
}
