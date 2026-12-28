import type { CoreContext } from "../context.js";

const mutations = new WeakMap<CoreContext, Promise<void>>();

export async function chatMutation<T>(current: CoreContext, work: () => Promise<T>): Promise<T> {
  const previous = mutations.get(current) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  mutations.set(current, next);
  await previous;
  try { return await work(); }
  finally {
    if (mutations.get(current) === next) mutations.delete(current);
    release();
  }
}
