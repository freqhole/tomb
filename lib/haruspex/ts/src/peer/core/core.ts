import type { PeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../../social/core/contracts.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { DEFAULT_REACHABILITY, parseReachability, type Reachability } from "../../social/profile/reachability.js";
import type { TraceFeed } from "../trace.js";
import type { Stream } from "../../transport/ports.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import { handleStream } from "./inbound.js";
import { runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createPresence } from "./presence/presence.js";
import { loadSettings } from "./presence/settings.js";
import { createRelay } from "./relay/relay.js";
import { createTimers } from "./timers.js";
import { createTrace } from "./trace.js";

export interface CoreSnapshot extends Pick<CoreContextOptions, "identity"> {
  readonly snapshot: SocialSnapshot;
  readonly online: ReadonlySet<PeerKey>;
  readonly audience: PresenceAudience;
  readonly reachability: Reachability;
  readonly findings: readonly EmergentItem[];
}

export interface PeerCore {
  readonly key: PeerKey;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<CoreSnapshot>;
  refresh(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  idle(): Promise<void>;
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
    const loaded = loadSettings(current).then((saved) => {
      current.reachability = parseReachability(Object.hasOwn(saved, "reachability")
        ? saved.reachability : options.reachability ?? DEFAULT_REACHABILITY);
      if (Object.hasOwn(saved, "audience")) current.audience = parsePresenceAudience(saved.audience);
    });
    const streams = new Set<Stream>();
    const unsubscribe = options.transport.onStream((from, stream) => {
      streams.add(stream);
      return current.track(loaded.then(() => handleStream(current, from, stream), () => {
        stream.close();
      }).finally(() => { streams.delete(stream); }));
    });
    stop = () => {
      unsubscribe();
      for (const stream of streams) stream.close();
    };
    const startup = (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
      await loaded;
      current.presence.start();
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
    async read() {
      const current = await quiet();
      const snapshot = await current.read();
      return {
        snapshot, identity: options.identity, online: current.presence.online(),
        audience: current.audience, reachability: current.reachability,
        findings: [...findings, ...current.inboundBudget.summary()],
      };
    },
    async refresh() {
      await ready;
      await ctx.relay.refresh();
    },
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
  };
}
