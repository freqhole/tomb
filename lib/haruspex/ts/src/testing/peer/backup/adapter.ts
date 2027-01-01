// backup scenario commands: `exportBackup` and the app copies: `setBackupCopy` (`app`, `on`),
// `refreshBackupCopies` and `findBackupCopy` (`code` or `codeFrom`). the recovery code a first
// copy shows once is kept by cast name, so another peer can find the copy with `codeFrom`; the
// view reports the last copy found and every app's copy switch. the twin of rust's
// `testing/peer/world/backup.rs`.

import type { LocalPeer } from "../../../peer/api.js";
import type { BackupResult } from "../../../peer/backup.js";
import { openBackup } from "../../../peer/core/backup/restore.js";
import { isRefusal, matchRefusal, type Outcome } from "../refusal.js";

const commands = ["exportBackup", "setBackupCopy", "refreshBackupCopies", "findBackupCopy"] as const;
type BackupScenarioCommand = typeof commands[number];

export function isBackupCommand(command: string): command is BackupScenarioCommand {
  return commands.some((name) => name === command);
}

export function createBackupStash() {
  return { codes: new Map<string, string>(), found: new Map<string, unknown>() };
}

const ok = { ok: true as const };
const check = (result: BackupResult<unknown>, refused: unknown): Outcome => isRefusal(refused) ? matchRefusal(result, refused)
  : result.ok ? ok : { ok: false, error: `${result.reason}: ${result.detail}` };

export function createBackupScenario(
  name: string, peer: LocalPeer, nameOf: (id: string) => string, stash = createBackupStash(),
) {
  const { codes, found } = stash;
  function codeArg(command: string, args: Readonly<Record<string, unknown>>): string | Outcome {
    if (typeof args.code === "string") return args.code;
    if (typeof args.codeFrom !== "string") return { ok: false, error: `${command} needs code or codeFrom` };
    return codes.get(args.codeFrom) ?? { ok: false, error: "no recovery code shown for that peer" };
  }
  async function run(command: BackupScenarioCommand, args: Readonly<Record<string, unknown>>): Promise<Outcome> {
    switch (command) {
      case "exportBackup": {
        if (args.scope !== undefined && args.scope !== "small" && args.scope !== "full") {
          return { ok: false, error: "exportBackup scope is small or full" };
        }
        return check(await peer.backup.exportFile(args.scope ?? "small"), args.refused);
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
          found.set(name, {
            hub: nameOf(result.value.hub), identity: nameOf(opened.payload.identity), friends: opened.payload.friends.length,
          });
        }
        return check(result, args.refused);
      }
    }
  }

  async function view() {
    const copies = await peer.backup.copies();
    if (!copies.ok) return { error: copies.reason };
    const code = await peer.backup.recoveryCode();
    if (!code.ok) return { error: code.reason };
    return {
      ...(found.has(name) && { found: found.get(name) }),
      codeStale: copies.value.codeStale,
      recoveryCodeStale: code.value.stale,
      copies: copies.value.copies.map((copy) => ({
        app: copy.app, hub: nameOf(copy.hub), state: copy.state, savedAt: copy.savedAt,
        ...(copy.reason !== null && { reason: copy.reason.code }),
      })),
    };
  }

  return { run, view };
}
