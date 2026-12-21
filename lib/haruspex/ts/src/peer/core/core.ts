import type { PeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../../social/contracts.js";
import { CoreContext, type CoreContextOptions, type EmergentItem } from "./context.js";
import { handleStream } from "./inbound.js";
import { runCommand, type CoreCommand, type CommandResult } from "./outbound.js";
import { createTimers } from "./timers.js";

export interface PeerCore {
  readonly key: PeerKey;
  run(command: CoreCommand): Promise<CommandResult>;
  read(): Promise<SocialSnapshot>;
  restart(): Promise<void>;
  close(): Promise<void>;
  idle(): Promise<void>;
  emergent(): readonly EmergentItem[];
}

export function createPeerCore(options: CoreContextOptions): PeerCore {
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
    const current = new CoreContext(settings);
    ctx = current;
    current.timers = createTimers(current);
    stop = options.transport.onStream((from, stream) =>
      current.track(handleStream(current, from, stream)));
    const startup = (async () => {
      await current.loadPeers();
      await current.timers.reconcile();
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
        await ctx.settled();
      }
    },
    idle: async () => { await quiet(); },
    emergent: () => findings,
  };
}
