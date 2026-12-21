// the peer core: a peer that runs the real social engine over a transport. it implements the
// scenario adapter, so the same scenarios can drive it in tests, storybook and (later) rust.

import type { PeerKey } from "../../identity/index.js";
import type { BlockedPage, BlockedQuery } from "../../social/blocked.js";
import type { CastName, ScenarioPeer } from "../../testing/peer/types.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import { scopeFor } from "./ids.js";
import { handleStream } from "./inbound.js";
import { runCommand } from "./outbound.js";
import { createTimers } from "./timers.js";
import { buildView } from "./view.js";

export interface PeerCoreOptions extends CoreContextOptions {
  /** the cast name this peer answers to as a ScenarioPeer; defaults to its display name. */
  readonly name?: CastName;
}

export interface PeerCore extends ScenarioPeer {
  readonly key: PeerKey;
  /** one page of blocked peers, newest first; an empty page when nobody is blocked. */
  blocked(query?: BlockedQuery): Promise<BlockedPage>;
  /** stops handling streams and cancels timers; the store is left as it is. */
  close(): Promise<void>;
  /** waits for work started by timers or streams that nobody else awaits. */
  idle(): Promise<void>;
  /** things the peer dropped, could not send or did not understand since it was created. */
  emergent(): readonly EmergentItem[];
}

export function createPeerCore(options: PeerCoreOptions): PeerCore {
  const name = options.name ?? (options.identity.card.displayName.toLowerCase() as CastName);
  const findings: EmergentItem[] = [];
  const settings: PeerCoreOptions = {
    ...options,
    onEmergent: (item) => {
      findings.push(item);
      options.onEmergent?.(item);
    },
  };
  let ctx: CoreContext;
  let stop: () => void = () => undefined;
  let ready: Promise<void>;

  function open(): Promise<void> {
    const current = new CoreContext(settings);
    ctx = current;
    current.timers = createTimers(current);
    stop = options.transport.onStream((from, stream) => handleStream(current, from, stream));
    return (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
    })();
  }
  ready = open();

  async function quiet(): Promise<CoreContext> {
    await ready;
    await ctx.settled();
    return ctx;
  }

  return {
    name,
    key: options.identity.key,
    async run(command, args) {
      const current = await quiet();
      const result = await runCommand(current, command, args);
      await current.settled();
      return result;
    },
    async view() {
      const current = await quiet();
      return buildView(await current.read(), (key: PeerKey) => current.nameOf(key));
    },
    async blocked(query) {
      const current = await quiet();
      const page = await current.service.listBlocked(
        scopeFor(current.key, current.peers()),
        current.clock.now(),
        query,
      );
      if (!page.ok) throw new Error(current.describe(page.error));
      return page.value;
    },
    async restart() {
      await this.close();
      ready = open();
      await ready;
    },
    async close() {
      await ready;
      stop();
      ctx.timers.close();
      await ctx.settled();
    },
    idle: async () => { await quiet(); },
    emergent: () => findings,
  };
}
