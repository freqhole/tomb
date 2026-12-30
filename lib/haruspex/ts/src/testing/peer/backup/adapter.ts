// backup scenario commands: `enableBackup`, `disableBackup`, `rotateBackup`, `restoreBackup`,
// `backupUsage` and `exportBackup`.
// the recovery code an enable shows once is kept by cast name, so another peer can restore with
// `codeFrom`; the view reports the status and the last restore. the twin of rust's
// `testing/peer/world/backup.rs`.

import type { PeerKey } from "../../../identity/index.js";
import type { LocalPeer } from "../../../peer/api.js";
import type { BackupResult } from "../../../peer/backup.js";
import { isRefusal, matchRefusal, type Outcome } from "../refusal.js";

const commands = ["enableBackup", "disableBackup", "rotateBackup", "restoreBackup", "backupUsage", "exportBackup"] as const;
type BackupScenarioCommand = typeof commands[number];

export function isBackupCommand(command: string): command is BackupScenarioCommand {
  return commands.some((name) => name === command);
}

// assumption (CHAT): module-wide, as rust's process-wide stash; the backup scenarios run one at a time.
const codes = new Map<string, string>();
const restored = new Map<string, unknown>();
const usages = new Map<string, unknown>();

const ok = { ok: true as const };
const check = (result: BackupResult<unknown>, refused: unknown): Outcome => isRefusal(refused) ? matchRefusal(result, refused)
  : result.ok ? ok : { ok: false, error: `${result.reason}: ${result.detail}` };

export function createBackupScenario(
  name: string, peer: LocalPeer, keyOf: (value: unknown) => PeerKey | undefined, nameOf: (id: string) => string,
) {
  async function run(command: BackupScenarioCommand, args: Readonly<Record<string, unknown>>): Promise<Outcome> {
    switch (command) {
      case "enableBackup":
      case "rotateBackup": {
        let result;
        if (command === "rotateBackup") result = await peer.backup.rotate();
        else {
          const hub = args.hub === undefined ? undefined : keyOf(args.hub);
          if (args.hub !== undefined && hub === undefined) return { ok: false, error: `unknown cast name ${String(args.hub)}` };
          result = await peer.backup.enable(hub);
        }
        if (result.ok && result.value.recoveryCode !== null) codes.set(name, result.value.recoveryCode);
        return check(result, args.refused);
      }
      case "disableBackup":
        return check(await peer.backup.disable(), args.refused);
      case "exportBackup": {
        if (args.scope !== undefined && args.scope !== "small" && args.scope !== "full") {
          return { ok: false, error: "exportBackup scope is small or full" };
        }
        return check(await peer.backup.exportFile(args.scope ?? "small"), args.refused);
      }
      case "restoreBackup": {
        let code: string;
        if (typeof args.code === "string") code = args.code;
        else if (typeof args.codeFrom === "string") {
          const shown = codes.get(args.codeFrom);
          if (shown === undefined) return { ok: false, error: "no recovery code shown for that peer" };
          code = shown;
        } else return { ok: false, error: "restoreBackup needs code or codeFrom" };
        restored.delete(name);
        const result = await peer.backup.restore(code);
        if (result.ok) {
          const { datasets, friends, generation } = result.value;
          const key = (datasets.identity as { key?: unknown } | undefined)?.key;
          restored.set(name, {
            identity: typeof key === "string" ? nameOf(key) : null, friends, generation, datasets: Object.keys(datasets).sort(),
          });
        }
        return check(result, args.refused);
      }
      case "backupUsage": {
        const result = await peer.backup.usage();
        if (result.ok) {
          if (typeof args.expectHubCount === "number" && result.value.hubs.length !== args.expectHubCount) {
            return { ok: false, error: "unexpected number of backup hubs" };
          }
          for (const hub of result.value.hubs) {
            if (hub.used !== hub.datasets.reduce((sum, dataset) => sum + dataset.bytes, 0)) {
              return { ok: false, error: "backup usage total does not match dataset sizes" };
            }
            if (hub.allowed !== undefined && hub.allowed < hub.used) {
              return { ok: false, error: "backup allowance is below usage" };
            }
            if (args.expectNoLimit === true && hub.allowed !== undefined) {
              return { ok: false, error: "unexpected backup allowance" };
            }
            if (Array.isArray(args.expectDatasets)) {
              const names = hub.datasets.map((dataset) => dataset.name).sort();
              if (JSON.stringify(names) !== JSON.stringify(args.expectDatasets)) {
                return { ok: false, error: "unexpected backup dataset names" };
              }
            }
          }
          usages.set(name, {
            hubs: result.value.hubs.map((hub) => ({ ...hub, hub: nameOf(hub.hub) })),
          });
        }
        return check(result, args.refused);
      }
    }
  }

  async function view() {
    const status = await peer.backup.status();
    if (!status.ok) return { error: status.reason };
    const { state, hub, seq, generation, pending, reason } = status.value;
    const last = restored.get(name);
    return {
      state, hub: hub === null ? null : nameOf(hub), seq, generation, pending,
      ...(reason !== null && { reason: reason.code }), ...(last !== undefined && { restored: last }),
      ...(usages.has(name) && { usage: usages.get(name) }),
    };
  }

  return { run, view };
}
