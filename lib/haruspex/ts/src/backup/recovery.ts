// arming a backup key and the recovery string. arming draws, in this order (the shared fixtures
// depend on it): the recovery code 32, the backup key's signer seed 32, the wrap nonce 12. the seed
// is sealed once into `backup_key.wrapped` under a key only the code derives; live devices keep
// the maintenance material, which seals new files and finds copies but cannot sign or open
// `wrapped`. the code is shown once as the recovery string and never stored.

import { base64url } from "../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey, type SuiteRef } from "../identity/foundation/index.js";
import { ed25519Signer } from "../identity/ed25519.js";
import { AES_GCM, BackupError, seal, suite, tuple, type BackupRng } from "./bundle.js";
import {
  backupKeyWrapKey, generateRecoveryCode, locator, parseRecoveryCode, recoveryCodeText, recoveryWrapKey,
} from "./slots.js";

const RECOVERY_PREFIX = "haruspex-recovery:";
const RECOVERY_V = "1";
const MAX_HUBS = 8;
const MAX_RECOVERY_BYTES = 1024;
const BACKUP_KEY_AAD = "haruspex-backup-key";

/** the payload's `backup_key`: the public key armed in device history and its sealed signer seed. */
export interface SealedBackupKey {
  key: PeerKey;
  wrapped: { suite: SuiteRef; nonce: string; ciphertext: string };
}

/** what live devices keep after arming; shared only over private sibling sync. */
export interface BackupMaintenance {
  backup_key: SealedBackupKey;
  /** the recovery slot's wrap key: `sealFile` takes it in place of the code. */
  wrap_key: Uint8Array<ArrayBuffer>;
  /** `locator:<hex>`, where relay hubs keep copies. */
  locator: string;
  /** the relay hubs printed in the recovery string, distinct and sorted. */
  hubs: PeerKey[];
}

/** a freshly armed backup key. the caller erases `code` and `seed` (`fill(0)`) once used. */
export interface ArmedBackupKey {
  /** shown once through `recoveryString`, never stored. */
  code: Uint8Array<ArrayBuffer>;
  /** the backup key's signer seed: signs only its acceptance of the arm. */
  seed: Uint8Array<ArrayBuffer>;
  maintenance: BackupMaintenance;
}

const invalidCode = () => new BackupError({ code: "recovery_code_invalid" });

function hubList(hubs: readonly PeerKey[]): PeerKey[] {
  const list = [...new Set(hubs)].sort();
  if (list.length > MAX_HUBS) throw invalidCode();
  return list;
}

/** arms a new backup key for `identity`, printing `hubs` in its recovery string. */
export async function armBackupKey(
  identity: PeerKey, hubs: readonly PeerKey[], rng: BackupRng,
): Promise<ArmedBackupKey> {
  const printed = hubList(hubs);
  const code = generateRecoveryCode(rng);
  const seed = rng.draw(32);
  const nonce = rng.draw(12);
  const { key } = ed25519Signer(seed);
  const wrapping = await backupKeyWrapKey(code);
  const ciphertext = await seal(wrapping, nonce, seed, tuple([BACKUP_KEY_AAD, identity, key]));
  wrapping.fill(0);
  return {
    code, seed,
    maintenance: {
      backup_key: { key, wrapped: { suite: suite(AES_GCM), nonce: base64url(nonce), ciphertext: base64url(ciphertext) } },
      wrap_key: await recoveryWrapKey(code), locator: await locator({ kind: "recovery_code", code }), hubs: printed,
    },
  };
}

/** `haruspex-recovery:1:<code>[@<hub>[,<hub>]...]`, the same text for the screen and the QR code. */
export function recoveryString(code: Uint8Array, hubs: readonly PeerKey[]): string {
  const list = hubList(hubs);
  const text = `${RECOVERY_PREFIX}${RECOVERY_V}:${recoveryCodeText(code)}${list.length > 0 ? `@${list.join(",")}` : ""}`;
  if (new TextEncoder().encode(text).length > MAX_RECOVERY_BYTES) throw invalidCode();
  return text;
}

/**
 * the code and the hubs to ask, from a recovery string or a bare code. the length is checked before
 * anything else; a newer version refuses with `recovery_code_unsupported`; a hub of a key scheme this
 * build does not know is skipped; any other malformed part refuses the whole string.
 */
export function parseRecoveryString(input: string): { code: Uint8Array<ArrayBuffer>; hubs: PeerKey[] } {
  if (new TextEncoder().encode(input).length > MAX_RECOVERY_BYTES) throw invalidCode();
  const text = input.trim();
  if (!text.startsWith(RECOVERY_PREFIX)) return { code: parseRecoveryCode(text), hubs: [] };
  const [version, rest] = text.slice(RECOVERY_PREFIX.length).split(/:(.*)/s);
  if (version !== RECOVERY_V) {
    throw /^[1-9][0-9]*$/.test(version) && rest !== undefined
      ? new BackupError({ code: "recovery_code_unsupported" })
      : invalidCode();
  }
  const [codeText, hubText, ...more] = (rest ?? "").split("@");
  if (more.length > 0) throw invalidCode();
  const code = parseRecoveryCode(codeText);
  if (hubText === undefined) return { code, hubs: [] };
  const listed = hubText.split(",");
  if (listed.length > MAX_HUBS || listed.some((hub, at) => at > 0 && hub <= listed[at - 1])) throw invalidCode();
  const hubs: PeerKey[] = [];
  for (const hub of listed) {
    const parsed = parsePeerKey(hub);
    if (!parsed.ok || parsed.peer_key !== hub) throw invalidCode();
    if (!("wire_name" in parsed.parsed.scheme)) hubs.push(parsed.peer_key);
  }
  return { code, hubs };
}
