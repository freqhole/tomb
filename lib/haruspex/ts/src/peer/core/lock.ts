// serializes store transactions: begin waits until the previous transaction has committed or
// rolled back. the peer handles several streams at once and the stores accept one writer;
// the lock is per transaction, never held across network sends.

import type { SocialStore, SocialTransaction } from "../../social/core/contracts.js";
import { SocialStoreError } from "../../social/core/store-error.js";
import { isOpaqueSyncKind, type SyncRecord } from "../../sync/merge.js";
import type { createSyncStore } from "../../sync/store.js";

async function storeCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SocialStoreError) throw error;
    throw new SocialStoreError("unavailable", error instanceof Error ? error.message : String(error));
  }
}

export function serializeStore(store: SocialStore, onChange?: () => void, syncHooks?: () => {
  readonly scope: ReturnType<typeof createSyncStore>["scope"];
  readonly prepare: ReturnType<typeof createSyncStore>["prepare"];
  readonly stampWritten: ReturnType<typeof createSyncStore>["stampWritten"];
  pushed(records: readonly SyncRecord[]): void;
}): SocialStore {
  let tail: Promise<void> = Promise.resolve();
  return {
    async begin(): Promise<SocialTransaction> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      let tx: SocialTransaction;
      try {
        tx = await storeCall(() => store.begin());
      } catch (error) {
        release();
        throw error;
      }
      let changed = false;
      const sync = syncHooks?.();
      const pushed: SyncRecord[] = [];
      // whole-row synced writes, stamped just before the commit unless their writer already did.
      const written = new Map<string, readonly [string, string]>();
      const closing = async (close: () => Promise<void>): Promise<void> => {
        try {
          await storeCall(close);
        } finally {
          release();
        }
      };
      return {
        load: (scope, mode) => storeCall(() => tx.load(scope, mode)),
        loadOpaque: (kind, id, limits) => storeCall(() => tx.loadOpaque(kind, id, limits)),
        listOpaque: (kind, limits) => storeCall(() => tx.listOpaque(kind, limits)),
        compareExchangeOpaque: async (kind, id, expected, next, limits) => {
          const done = await storeCall(() => tx.compareExchangeOpaque(kind, id, expected, next, limits));
          if (sync && isOpaqueSyncKind(kind)) written.set(JSON.stringify([kind, id]), [kind, id]);
          return done;
        },
        async putOrdered(kind, stream, entry) {
          const added = await storeCall(() => tx.putOrdered(kind, stream, entry));
          changed ||= added;
          return added;
        },
        async replaceOrdered(kind, stream, id, value) {
          const replaced = await storeCall(() => tx.replaceOrdered(kind, stream, id, value));
          changed ||= replaced;
          return replaced;
        },
        pageOrdered: (kind, stream, page) => storeCall(() => tx.pageOrdered(kind, stream, page)),
        loadClaim: (id) => storeCall(() => tx.loadClaim(id)),
        claimFirstWins: (decision) => storeCall(() => tx.claimFirstWins(decision)),
        async apply(delta, mode) {
          const prepared = sync && mode !== "sync" && delta.operations.length > 0
            ? sync.prepare(delta, await storeCall(() => tx.load(sync.scope, "sync")), pushed) : delta;
          await storeCall(() => tx.apply(prepared, mode));
          changed ||= delta.operations.length > 0;
        },
        async applyAndFinalize(claimId, reports) {
          const result = await storeCall(() => tx.applyAndFinalize(claimId, reports,
            sync && ((delta, current) => sync.prepare(delta, current, pushed))));
          changed ||= result.decision.delta.operations.length > 0;
          return result;
        },
        async commit() {
          if (sync && written.size) {
            try {
              pushed.push(...await storeCall(() => sync.stampWritten(tx, written.values())));
            } catch (error) {
              await closing(() => tx.rollback());
              throw error;
            }
          }
          await closing(() => tx.commit());
          if (changed) onChange?.();
          if (pushed.length) sync?.pushed(pushed);
        },
        rollback: () => closing(() => tx.rollback()),
      };
    },
  };
}
