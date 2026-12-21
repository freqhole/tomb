import type { PeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import type { PresenceAudience } from "../../social/profile/presence.js";
import { DEFAULT_PRESENCE_AUDIENCE } from "../../social/profile/presence.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import { handleStream } from "./inbound.js";
import { runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createPresence } from "./presence/presence.js";
import { createRelay } from "./relay/relay.js";
import { createTimers } from "./timers.js";
import { createTrace } from "./trace.js";
import type { TraceFeed } from "../trace.js";

export interface PeerCore {
  readonly key: PeerKey;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<SocialSnapshot>;
  /** the friends whose heartbeat is recent enough; in memory only. */
  online(): ReadonlySet<PeerKey>;
  /** who may see this peer online right now. */
  presenceAudience(): PresenceAudience;
  restart(): Promise<void>;
  close(): Promise<void>;
  idle(): Promise<void>;
  emergent(): readonly EmergentItem[];
  trace: TraceFeed;
}

export function createPeerCore(options: CoreContextOptions): PeerCore {
  const trace = createTrace(options.clock);
  const findings: EmergentItem[] = [];
  const settings: CoreContextOptions = {
    ...options,
    onEmergent: (item) => {
      findings.push(item);
      options.onChange?.();
      options.onEmergent?.(item);
    },
  };
  let ctx: CoreContext;
  let stop: () => void = () => undefined;
  let commandTail = Promise.resolve();

  function open(): Promise<void> {
    const current = new CoreContext(settings, trace);
    ctx = current;
    current.timers = createTimers(current);
    current.presence = createPresence(current, options.presence);
    current.relay = createRelay(current);
    stop = options.transport.onStream((from, stream) =>
      current.track(handleStream(current, from, stream)));
    const startup = (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
      await current.presence.start();
      current.relay.start();
    })();
    void startup.catch((error: unknown) => {
      current.emergent("startup_error", error instanceof Error ? error.message : String(error));
    });
    return startup;
  }
  let ready = open();

  async function quiet(): Promise<CoreContext> {
    await ready;
    await ctx.settled();
    return ctx;
  }

  return {
    key: options.identity.key,
    trace: trace.subscribe,
    run(command) {
      const work = commandTail.then(async () => {
        const current = await quiet();
        const result = await runCommand(current, command);
        await current.settled();
        return result;
      });
      commandTail = work.then(() => undefined, () => undefined);
      return work;
    },
    async read() { return (await quiet()).read(); },
    online: () => ctx?.presence.online() ?? new Set(),
    presenceAudience: () => ctx?.presence.audience() ?? DEFAULT_PRESENCE_AUDIENCE,
    async restart() {
      await this.close();
      ready = open();
      await ready;
    },
    async close() {
      await commandTail;
      try {
        await ready;
      } finally {
        stop();
        ctx.timers.close();
        ctx.presence.close();
        ctx.relay.close();
        await ctx.settled();
      }
    },
    idle: async () => { await quiet(); },
    emergent: () => findings,
  };
}
