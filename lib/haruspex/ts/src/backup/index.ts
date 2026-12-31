// the encrypted identity backup, the ts twin of rust's `backup` module: the foundation's
// `EncryptedBundle` with passkey and recovery-code slots, the dataset registry, the backup control
// record, the pure `build` (datasets in, bundle bytes out) and `importBundle` (bundle bytes in,
// datasets out), the `.haruspex-backup` file's `sealFile` / `openFile`, and arming a backup key with
// its recovery string. hkdf and aes-gcm run on WebCrypto `subtle`, so those calls are async.
//
// never depends on: stores, the relay (beyond the write-key proof bytes of `relay/id.ts`), the
// peer core, the clock or io; time, ids and randomness come in as parameters (`seededBackupRng`
// in tests).
//
// removal: delete this directory.

export { build, type BuildInput } from "./build.js";
export {
  BackupError, BUNDLE_V, osBackupRng, seededBackupRng, type BackupFailure, type BackupRng, type BundleInvalid,
  type EncryptedBundle, type EncryptedRecord, type KeySlot,
} from "./bundle.js";
export {
  CONTROL_DATASET, mergeControl, newControlRecord, putProof, retractProof, writePub, type BackupRelayProof,
  type BackupTarget, type ControlRecord,
} from "./control.js";
export { DatasetRegistry, DEFAULT_SIZE_POLICY, type Datasets, type DatasetSpec, type SizePolicy } from "./datasets.js";
export { FILE_CAPS, FILE_FORMAT, FILE_MAX_DEPTH, FILE_V, openFile, sealFile } from "./file.js";
export { importBundle, type Imported } from "./import.js";
export {
  armBackupKey, parseRecoveryString, recoveryString, type ArmedBackupKey, type BackupMaintenance, type SealedBackupKey,
} from "./recovery.js";
export {
  addSlot, BACKUP_LABEL, generateRecoveryCode, locator, parseRecoveryCode, prfSalt, recoveryCodeText, type Unlock,
} from "./slots.js";
