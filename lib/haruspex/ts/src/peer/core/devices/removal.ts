import type { DeviceOp } from "../../../devices/ops.js";
import { MAX_DEVICE_OPS } from "../../../devices/schema.js";
import { MAX_UNIX_MILLIS, UnixMillisSchema } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { CoreContext } from "../context.js";
import { readJoinedApps } from "../joined-apps.js";
import { OUTBOX_UNREACHABLE } from "../outbox.js";
import { decodeWire } from "../relay/session.js";
import { dialIdentity } from "./dial.js";
import { isFriend } from "./directory.js";
import { encodeOps, removalEvidence } from "./exchange.js";

const REMOVAL_OUTBOX = "device-removal";

async function removalTargets(ctx: CoreContext) {
  const targets = new Set((await readJoinedApps(ctx.store)).map(({ authority }) => authority));
  for (const edge of (await ctx.read()).edges) {
    if (edge.deleted_at == null && edge.peer_key && isFriend(edge.status)) targets.add(edge.peer_key);
  }
  targets.delete(ctx.key);
  return targets;
}

export function registerRemovalOutbox(ctx: CoreContext) {
  if (!ctx.devices) return;
  ctx.outbox.register(REMOVAL_OUTBOX, {
    retryEarlyAfterUnreachable: true,
    async send({ target, payloadRef }) {
      const retry = { status: "retry", reason: OUTBOX_UNREACHABLE } as const;
      if (!isFriend(liveEdge(await ctx.readSender(target), target)?.status) &&
          !(await readJoinedApps(ctx.store)).some(({ authority }) => authority === target)) return { status: "cancelled" };
      const own = await ctx.devices?.ownHistory();
      if (own?.set?.retired || !own?.set?.devices.some(({ key, status }) =>
        key === ctx.options.transport.self && status === "active")) return retry;
      const removal = own.ops.find(({ id }) => id === payloadRef);
      if (!removal) return { status: "cancelled" };
      const batch = removalEvidence(own.ops, removal);
      const opened = await dialIdentity(ctx, target);
      if (!opened) return retry;
      const { stream } = opened;
      const cancel = ctx.clock.schedule(UnixMillisSchema.parse(
        Math.min(ctx.clock.now() + 30_000, MAX_UNIX_MILLIS),
      ), () => stream.close());
      try {
        // a newly eligible destination must not learn private labels from a dependency.
        if (batch.length > 1 && batch.length <= MAX_DEVICE_OPS && batch.every(({ statement }) => statement.label === undefined)) {
          await stream.send(encodeOps(ctx.key, batch));
        }
        await stream.send(encodeOps(ctx.key, [removal]));
        for await (const frame of stream.frames()) {
          const ack = decodeWire(frame);
          if (ack?.type === "haruspex:device-ops" && ack.identity === ctx.key &&
              ack.ops.length === 1 && ack.ops[0].id === removal.id) return { status: "accepted" };
          break;
        }
        return retry;
      } catch {
        return retry;
      } finally {
        cancel();
        stream.close();
      }
    },
  });
}

export async function queueRemoval(ctx: CoreContext, removal: DeviceOp) {
  const targets = await removalTargets(ctx);
  const items = [];
  const tx = await ctx.store.begin();
  try {
    for (const target of targets) {
      const result = await ctx.outbox.insert(tx, {
        id: ctx.ids.next(REMOVAL_OUTBOX), kind: REMOVAL_OUTBOX, target,
        payloadRef: removal.id, expiresAt: UnixMillisSchema.parse(MAX_UNIX_MILLIS),
      });
      if (result.ok) items.push(result.value);
      else ctx.emergent("device_removal_queue_failed", result.detail, target);
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  }
  for (const item of items) void ctx.track(ctx.outbox.committed(item));
}
