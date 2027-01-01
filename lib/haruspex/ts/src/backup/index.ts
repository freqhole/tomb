// the encrypted identity backup, the ts twin of rust's `backup` module: the `.haruspex-backup`
// file's `sealFile` / `openFile` (one recovery-code slot), the recovery code and its string,
// arming a backup key, and the copy write key's relay proofs. hkdf and aes-gcm run on WebCrypto
// `subtle`, so those calls are async.
//
// never depends on: stores, the relay (beyond the write-key proof bytes of `relay/id.ts`), the
// peer core, the clock or io; time, ids and randomness come in as parameters (`seededBackupRng`
// in tests).
//
// removal: delete this directory.

export {
  BackupError, osBackupRng, seededBackupRng, type BackupFailure, type BackupRng, type BundleInvalid,
} from "./bundle.js";
export { FILE_CAPS, FILE_FORMAT, FILE_MAX_DEPTH, FILE_V, openFile, sealFile } from "./file.js";
export {
  armBackupKey, parseRecoveryString, recoveryString, type ArmedBackupKey, type BackupMaintenance, type SealedBackupKey,
} from "./recovery.js";
export { generateRecoveryCode, locator, parseRecoveryCode, recoveryCodeText } from "./slots.js";
export { putProof, retractProof, type BackupRelayProof } from "./write-key.js";
