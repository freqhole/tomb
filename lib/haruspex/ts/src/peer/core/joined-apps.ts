import type { PeerKey } from "../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { OpaqueSocialRecord, SocialStore, SocialTransaction } from "../../social/core/contracts.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import { joinedAppSchema, JOINED_APP_KIND as KIND } from "../joined-apps/schema.js";
import { putRecord } from "./chat/records.js";
import type { CoreContext } from "./context.js";

function readJoinedApp(row: OpaqueSocialRecord | null) {
  if (!row || row.version !== 1 || row.deletedAt !== null) return;
  const app = joinedAppSchema.safeParse(row.value);
  if (app.success && `${app.data.authority}/${app.data.app}` === row.id) return app.data;
}

export async function listJoinedApps(tx: SocialTransaction) {
  return (await tx.listOpaque(KIND, DEFAULT_RECORD_LIMITS)).map(readJoinedApp).filter(app => app !== undefined);
}

export async function readJoinedApps(store: SocialStore) {
  const tx = await store.begin();
  try {
    return await listJoinedApps(tx);
  } finally {
    await tx.rollback();
  }
}

export async function hasJoinedApp(store: SocialStore, app: string, authority: PeerKey): Promise<boolean> {
  return await joinedAppRevision(store, app, authority) !== undefined;
}

export async function joinedAppRevision(store: SocialStore, app: string, authority: PeerKey): Promise<number | undefined> {
  const id = RecordIdSchema.parse(`${authority}/${app}`);
  const tx = await store.begin();
  try {
    const row = await tx.loadOpaque(KIND, id, DEFAULT_RECORD_LIMITS);
    return row && readJoinedApp(row) ? row.revision : undefined;
  } finally {
    await tx.rollback();
  }
}

export async function writeJoinedApp(
  ctx: Pick<CoreContext, "store" | "clock"> & Partial<Pick<CoreContext, "sync" | "syncStore" | "track">>,
  authority: string, app: string, join: boolean, expectedRevision?: number,
) {
  const joined = joinedAppSchema.parse({ authority, app, joined_at: ctx.clock.now() });
  const id = RecordIdSchema.parse(`${joined.authority}/${app}`);
  const tx = await ctx.store.begin();
  let committing = false;
  try {
    const previous = await tx.loadOpaque(KIND, id, DEFAULT_RECORD_LIMITS);
    if (previous && previous.version !== 1) throw new Error("unsupported joined app record version");
    if (expectedRevision !== undefined && previous?.revision !== expectedRevision) return false;
    if ((previous?.deletedAt === null) === join) return false;
    const row = await putRecord(tx, KIND, id, join ? joined : null, previous ?? undefined, joined.joined_at, !join);
    const stamp = ctx.sync && await ctx.syncStore?.stampJoinedApp(tx, row, previous);
    committing = true;
    await tx.commit();
    if (ctx.sync && stamp) ctx.track?.(ctx.sync.push([stamp]));
    return true;
  } finally {
    if (!committing) await tx.rollback();
  }
}
