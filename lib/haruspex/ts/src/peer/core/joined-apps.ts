import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { SocialStore } from "../../social/core/contracts.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import { joinedAppSchema } from "../joined-apps/schema.js";
import { putRecord } from "./chat/records.js";
import type { CoreContext } from "./context.js";

const KIND = "peer_joined_app";

export async function readJoinedApps(store: SocialStore) {
  const tx = await store.begin();
  try {
    return (await tx.listOpaque(KIND, DEFAULT_RECORD_LIMITS)).flatMap(row => {
      if (row.version !== 1 || row.deletedAt !== null) return [];
      const app = joinedAppSchema.safeParse(row.value);
      return app.success && `${app.data.authority}/${app.data.app}` === row.id ? [app.data] : [];
    });
  } finally {
    await tx.rollback();
  }
}

export async function writeJoinedApp(ctx: Pick<CoreContext, "store" | "clock">, authority: string, app: string, join: boolean) {
  const joined = joinedAppSchema.parse({ authority, app, joined_at: ctx.clock.now() });
  const id = RecordIdSchema.parse(`${joined.authority}/${app}`);
  const tx = await ctx.store.begin();
  let committing = false;
  try {
    const previous = await tx.loadOpaque(KIND, id, DEFAULT_RECORD_LIMITS);
    if (previous && previous.version !== 1) throw new Error("unsupported joined app record version");
    if ((previous?.deletedAt === null) === join) return false;
    await putRecord(tx, KIND, id, join ? joined : null, previous ?? undefined, joined.joined_at, !join);
    committing = true;
    await tx.commit();
    return true;
  } finally {
    if (!committing) await tx.rollback();
  }
}
