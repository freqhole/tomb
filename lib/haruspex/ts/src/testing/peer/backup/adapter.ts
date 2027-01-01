// backup scenario commands: `enableBackup`, `disableBackup`, `rotateBackup`, `restoreBackup`,
// `backupUsage`, `exportBackup` and the app copies: `setBackupCopy` (`app`, `on`),
// `refreshBackupCopies` and `findBackupCopy` (`code` or `codeFrom`).
// the recovery code an enable (or a first copy) shows once is kept by cast name, so another peer
// can restore with `codeFrom`; the view reports the status, the last restore, the last copy found
// and every app's copy switch. the twin of rust's `testing/peer/world/backup.rs`.

import type { PeerKey } from "../../../identity/index.js";
import type { LocalPeer } from "../../../peer/api.js";
import type { BackupResult } from "../../../peer/backup.js";
import { openBackup } from "../../../peer/core/backup/restore.js";
import { isRefusal, matchRefusal, type Outcome } from "../refusal.js";

const commands = [
  "enableBackup", "disableBackup", "rotateBackup", "restoreBackup", "backupUsage", "exportBackup",
  "setBackupCopy", "refreshBackupCopies", "findBackupCopy",
] as const;
type BackupScenarioCommand = typeof commands[number];

export function isBackupCommand(command: string): command is BackupScenarioCommand {
  return commands.some((name) => name === command);
}

export function createBackupStash() {
  return {
    codes: new Map<string, string>(), restored: new Map<string, unknown>(),
    usages: new Map<string, unknown>(), found: new Map<string, unknown>(),
  };
}

const ok = { ok: true as const };
const check = (result: BackupResult<unknown>, refused: unknown): Outcome => isRefusal(refused) ? matchRefusal(result, refused)
  : result.ok ? ok : { ok: false, error: `${result.reason}: ${result.detail}` };

export function createBackupScenario(
  name: string, peer: LocalPeer, keyOf: (value: unknown) => PeerKey | undefined, nameOf: (id: string) => string,
  stash = createBackupStash(),
) {
  const { codes, restored, usages, found } = stash;
  function codeArg(command: string, args: Readonly<Record<string, unknown>>): string | Outcome {
    if (typeof args.code === "string") return args.code;
    if (typeof args.codeFrom !== "string") return { ok: false, error: `${command} needs code or codeFrom` };
    return codes.get(args.codeFrom) ?? { ok: false, error: "no recovery code shown for that peer" };
  }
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
        const code = codeArg(command, args);
        if (typeof code !== "string") return code;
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
      case "setBackupCopy": {
        if (typeof args.app !== "string") return { ok: false, error: "setBackupCopy needs app" };
        const result = await peer.backup.setCopy(args.app, args.on !== false);
        if (result.ok && result.value.recoveryCode !== null) codes.set(name, result.value.recoveryCode);
        return check(result, args.refused);
      }
      case "refreshBackupCopies":
        return check(await peer.backup.refreshCopies(), args.refused);
      case "findBackupCopy": {
        const code = codeArg(command, args);
        if (typeof code !== "string") return code;
        found.delete(name);
        const result = await peer.backup.findCopy(code);
        if (result.ok) {
          const opened = await openBackup(result.value.bytes, code);
          opened.code.fill(0);
          found.set(name, { hub: nameOf(result.value.hub), identity: nameOf(opened.payload.identity) });
        }
        return check(result, args.refused);
      }
    }
  }

  async function view() {
    const status = await peer.backup.status();
    if (!status.ok) return { error: status.reason };
    const copies = await peer.backup.copies();
    if (!copies.ok) return { error: copies.reason };
    const { state, hub, seq, generation, pending, reason } = status.value;
    const last = restored.get(name);
    return {
      state, hub: hub === null ? null : nameOf(hub), seq, generation, pending,
      ...(reason !== null && { reason: reason.code }), ...(last !== undefined && { restored: last }),
      ...(usages.has(name) && { usage: usages.get(name) }),
      ...(found.has(name) && { found: found.get(name) }),
      codeStale: copies.value.codeStale,
      copies: copies.value.copies.map((copy) => ({
        app: copy.app, hub: nameOf(copy.hub), state: copy.state, savedAt: copy.savedAt,
        ...(copy.reason !== null && { reason: copy.reason.code }),
      })),
    };
  }

  return { run, view };
}
