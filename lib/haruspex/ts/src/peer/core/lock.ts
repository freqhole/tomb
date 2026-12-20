// serializes store transactions: begin waits until the previous transaction has committed or
// rolled back. the peer handles several streams at once and the stores accept one writer;
// the lock is per transaction, never held across network sends.

import type { SocialStore, SocialTransaction } from "../../social/contracts.js";

export function serializeStore(store: SocialStore): SocialStore {
  let tail: Promise<void> = Promise.resolve();
  return {
    async begin(): Promise<SocialTransaction> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      let tx: SocialTransaction;
      try {
        tx = await store.begin();
      } catch (error) {
        release();
        throw error;
      }
      const closing = async (close: () => Promise<void>): Promise<void> => {
        try {
          await close();
        } finally {
          release();
        }
      };
      return {
        load: (scope) => tx.load(scope),
        loadOpaque: (kind, id, limits) => tx.loadOpaque(kind, id, limits),
        listOpaque: (kind, limits) => tx.listOpaque(kind, limits),
        compareExchangeOpaque: (kind, id, expected, next, limits) =>
          tx.compareExchangeOpaque(kind, id, expected, next, limits),
        loadClaim: (id) => tx.loadClaim(id),
        claimFirstWins: (decision) => tx.claimFirstWins(decision),
        apply: (delta) => tx.apply(delta),
        applyAndFinalize: (claimId, reports) => tx.applyAndFinalize(claimId, reports),
        commit: () => closing(() => tx.commit()),
        rollback: () => closing(() => tx.rollback()),
      };
    },
  };
}
