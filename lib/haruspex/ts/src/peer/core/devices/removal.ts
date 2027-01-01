import type { DeviceOp } from "../../../devices/ops.js";
import { MAX_DEVICE_OPS } from "../../../devices/schema.js";
import type { PeerKey } from "../../../identity/index.js";
import { MAX_UNIX_MILLIS, UnixMillisSchema } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { CoreContext } from "../context.js";
import { readJoinedApps } from "../joined-apps.js";
import { OUTBOX_UNREACHABLE } from "../outbox.js";
import { decodeWire } from "../relay/session.js";
import { reconcilePeople } from "../backup/people.js";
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
      const own = await ctx.devices?.ownHistory();
      const removal = own?.ops.find(({ id }) => id === payloadRef);
      const active = !own?.set?.retired && own?.set?.devices.some(({ key, status }) =>
        key === ctx.options.transport.self && status === "active");
      // a recovery goes to the file's witnesses, friends or not, until a refusal bars this device.
      const recovery = removal?.statement.kind === "recover_key";
      if (recovery && !active) return { status: "cancelled" };
      if (!recovery && !isFriend(liveEdge(await ctx.readSender(target), target)?.status) &&
          !(await readJoinedApps(ctx.store)).some(({ authority }) => authority === target)) return { status: "cancelled" };
      if (!active) return retry;
      if (!own || !removal) return { status: "cancelled" };
      const batch = removalEvidence(own.ops, removal);
      const opened = await dialIdentity(ctx, target);
      if (!opened) return retry;
      const { stream } = opened;
      const cancel = ctx.clock.schedule(UnixMillisSchema.parse(
        Math.min(ctx.clock.now() + 30_000, MAX_UNIX_MILLIS),
      ), () => stream.close());
      try {
        if (batch.length > 1 && batch.length <= MAX_DEVICE_OPS) {
          await stream.send(encodeOps(ctx.key, batch));
        }
        await stream.send(encodeOps(ctx.key, [removal]));
        for await (const frame of stream.frames()) {
          const ack = decodeWire(frame);
          if (ack?.type !== "haruspex:device-ops" || ack.identity !== ctx.key) break;
          if (ack.ops.length === 1 && ack.ops[0].id === removal.id) {
            // the unchanged echo verifies this device to the witness; only then ask it.
            if (recovery) {
              stream.close();
              await reconcilePeople(ctx, target).catch(() =>
                ctx.emergent("restore_people_check_failed", "could not ask a restored friend or app host", target));
            }
            return { status: "accepted" };
          }
          // a refusal carries what defeats the recovery; replay decides, the witness isn't trusted.
          if (recovery && await ctx.devices?.learn(ctx.key, ack.ops)) {
            ctx.options.onChange?.();
            return { status: "cancelled" };
          }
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

export async function queueRemoval(ctx: CoreContext, removal: DeviceOp, targets?: Iterable<PeerKey>) {
  targets ??= await removalTargets(ctx);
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

const ownRecovery = (ctx: CoreContext, ops: readonly DeviceOp[]) => ops.find(({ statement }) =>
  statement.kind === "recover_key" && statement.key === ctx.options.transport.self);

/** this device's recovery, when the file's backup key signed it. */
export async function fileRecovery(ctx: CoreContext, fileOps: readonly DeviceOp[]) {
  const own = await ctx.devices?.ownHistory();
  const recovery = own && ownRecovery(ctx, own.ops);
  return recovery && fileOps.some(({ statement }) => statement.kind === "add_backup_key" && statement.key === recovery.statement.by)
    ? recovery : undefined;
}

/** after a restore, sends this device's recovery to the file's witnesses once. */
export async function queueRecovery(ctx: CoreContext, fileOps: readonly DeviceOp[], witnesses: Iterable<PeerKey>) {
  const recovery = await fileRecovery(ctx, fileOps);
  if (!recovery || (await ctx.outbox.items(REMOVAL_OUTBOX)).some(({ payloadRef }) => payloadRef === recovery.id)) return;
  await queueRemoval(ctx, recovery, new Set([...witnesses].filter((peer) => peer !== ctx.key)));
}

/** null with no witness asked, else whether one echoed the recovery of this device. */
export async function recoveryAgreed(ctx: CoreContext, ops: readonly DeviceOp[]) {
  const recovery = ownRecovery(ctx, ops);
  const asked = recovery ? (await ctx.outbox.items(REMOVAL_OUTBOX)).filter(({ payloadRef }) => payloadRef === recovery.id) : [];
  return asked.length ? asked.some(({ status }) => status === "delivered") : null;
}
