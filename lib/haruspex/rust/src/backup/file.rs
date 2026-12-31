//! the `.haruspex-backup` file, v1: one recovery-code slot (generation 1) wraps a fresh dataset
//! key, and one aes-256-gcm-v1 operation seals the canonical plaintext under
//! `tuple("haruspex-backup-file/v1", canonical_json(header))`, where the header is the outer
//! object without `ciphertext`. pure: the caller brings the plaintext and the rng.
//!
//! sealing takes the stored recovery wrap key, never the code, so a device that keeps only the
//! maintenance material can seal new snapshots. draw order (the shared fixtures depend on it):
//! dataset key 32, bundle id 16, slot id 16, slot nonce 12, payload nonce 12.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

use super::bundle::{is_suite, open, seal, suite, tuple, DatasetKey, KeySlot, AES_GCM};
use super::slots::{add_recovery_slot, open_slot};
use super::{BackupError, BackupRng, BundleInvalid, RecoveryCode, Unlock};
use crate::identity::signing::{base64url_decode, base64url_encode};
use crate::record::canonical_json;

pub const FILE_FORMAT: &str = "haruspex-backup-file";
pub const FILE_V: u64 = 1;
const FILE_AAD: &str = "haruspex-backup-file/v1";
const MIB: usize = 1_048_576;
const TAG: usize = 16;
const SLOT_KEYS: [&str; 8] = [
    "generation",
    "kdf_suite",
    "kind",
    "nonce",
    "salt",
    "slot_id",
    "wrap_suite",
    "wrapped_key",
];
/// json nesting depth of the plaintext, root at 1.
pub const FILE_MAX_DEPTH: usize = 16;

/// `small` keeps the identity, devices, profile, settings and friends; `full` adds joined apps,
/// groups and chat history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum BackupScope {
    #[serde(rename = "small")]
    Small,
    #[serde(rename = "full")]
    Full,
}

impl BackupScope {
    pub fn max_file_bytes(self) -> usize {
        match self {
            BackupScope::Small => 6 * MIB,
            BackupScope::Full => 44 * MIB,
        }
    }

    pub fn max_plaintext_bytes(self) -> usize {
        match self {
            BackupScope::Small => 4 * MIB,
            BackupScope::Full => 32 * MIB,
        }
    }
}

/// the depth of `value`, root at 1; stops counting past `FILE_MAX_DEPTH`.
pub fn json_depth(value: &Value) -> usize {
    fn depth(value: &Value, at: usize) -> usize {
        if at > FILE_MAX_DEPTH {
            return at;
        }
        match value {
            Value::Array(items) => items.iter().map(|item| depth(item, at + 1)).max(),
            Value::Object(fields) => fields.values().map(|item| depth(item, at + 1)).max(),
            _ => None,
        }
        .unwrap_or(at)
    }
    depth(value, 1)
}

fn too_large(bytes: usize, cap: usize) -> BackupError {
    BackupError::TooLarge {
        dataset: None,
        bytes,
        cap,
    }
}

fn header_aad(header: &Value) -> Result<Vec<u8>, BackupError> {
    let text = canonical_json(header).map_err(|_| BundleInvalid::Malformed)?;
    Ok(tuple(&[FILE_AAD, &text]))
}

/// seals `plaintext` (the closed payload object) into file bytes under the stored recovery wrap
/// key (`RecoveryCode::wrap_key`) and a fresh dataset key.
pub fn seal_file(
    plaintext: &Value,
    scope: BackupScope,
    wrap_key: &[u8; 32],
    rng: &mut BackupRng,
) -> Result<Vec<u8>, BackupError> {
    if json_depth(plaintext) > FILE_MAX_DEPTH {
        return Err(BundleInvalid::DatasetInvalid.into());
    }
    let text = canonical_json(plaintext).map_err(|_| BundleInvalid::DatasetInvalid)?;
    if text.len() > scope.max_plaintext_bytes() {
        return Err(too_large(text.len(), scope.max_plaintext_bytes()));
    }
    let key = DatasetKey::generate(rng);
    let bundle_id = uuid::Builder::from_random_bytes(rng.draw()).into_uuid();
    let slot = add_recovery_slot(wrap_key, 1, &key, rng);
    let nonce: [u8; 12] = rng.draw();
    let mut outer = json!({
        "format": FILE_FORMAT,
        "v": FILE_V,
        "scope": scope,
        "bundle_id": bundle_id,
        "ciphertext_suite": suite(AES_GCM),
        "slot": slot,
        "nonce": base64url_encode(&nonce),
    });
    let ciphertext = seal(
        key.as_bytes(),
        &nonce,
        text.as_bytes(),
        &header_aad(&outer)?,
    );
    outer["ciphertext"] = Value::from(base64url_encode(&ciphertext));
    let bytes = canonical_json(&outer)
        .map_err(|_| BundleInvalid::Malformed)?
        .into_bytes();
    if bytes.len() > scope.max_file_bytes() {
        return Err(too_large(bytes.len(), scope.max_file_bytes()));
    }
    Ok(bytes)
}

fn uuid_v4(value: Option<&Value>) -> bool {
    let Some(text) = value.and_then(Value::as_str) else {
        return false;
    };
    let bytes = text.as_bytes();
    let hex = |at: usize| matches!(bytes[at], b'0'..=b'9' | b'a'..=b'f');
    bytes.len() == 36
        && (0..36).all(|at| match at {
            8 | 13 | 18 | 23 => bytes[at] == b'-',
            14 => bytes[at] == b'4',
            19 => matches!(bytes[at], b'8' | b'9' | b'a' | b'b'),
            _ => hex(at),
        })
}

/// the outer object and its slot must be closed and well formed before any crypto runs.
fn well_formed(value: &Value) -> bool {
    let Some(slot) = value.get("slot").and_then(Value::as_object) else {
        return false;
    };
    let mut keys: Vec<&str> = slot.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys == SLOT_KEYS
        && slot.get("kind").and_then(Value::as_str) == Some("recovery_code")
        && uuid_v4(value.get("bundle_id"))
        && uuid_v4(slot.get("slot_id"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Outer {
    format: String,
    v: u64,
    scope: BackupScope,
    bundle_id: Uuid,
    ciphertext_suite: crate::identity::foundation::SuiteRef,
    slot: KeySlot,
    nonce: String,
    ciphertext: String,
}

/// the strict envelope reader: tier length before parsing, exact canonical bytes, known format,
/// version and suites, then the slot and the authenticated payload. the payload's allowlist is
/// the importer's job; this returns its canonical json value only.
pub fn open_file(bytes: &[u8], code: &RecoveryCode) -> Result<(BackupScope, Value), BackupError> {
    let cap = BackupScope::Full.max_file_bytes();
    if bytes.len() > cap {
        return Err(too_large(bytes.len(), cap));
    }
    let mut value: Value = serde_json::from_slice(bytes).map_err(|_| BundleInvalid::Malformed)?;
    if value.get("format").and_then(Value::as_str) != Some(FILE_FORMAT) {
        return Err(BundleInvalid::Malformed.into());
    }
    if value.get("v").and_then(Value::as_u64) != Some(FILE_V) {
        return Err(BundleInvalid::UnsupportedVersion.into());
    }
    let outer: Outer =
        serde_json::from_value(value.clone()).map_err(|_| BundleInvalid::Malformed)?;
    if !well_formed(&value) {
        return Err(BundleInvalid::Malformed.into());
    }
    if canonical_json(&value)
        .ok()
        .map(String::into_bytes)
        .as_deref()
        != Some(bytes)
    {
        return Err(BundleInvalid::Malformed.into());
    }
    if bytes.len() > outer.scope.max_file_bytes() {
        return Err(too_large(bytes.len(), outer.scope.max_file_bytes()));
    }
    if !is_suite(&outer.ciphertext_suite, AES_GCM) {
        return Err(BundleInvalid::UnknownSuite.into());
    }
    if !matches!(
        &outer.slot,
        KeySlot::RecoveryCode { generation: 1, wrapped_key, .. } if wrapped_key.len() == 32 + TAG
    ) || outer.bundle_id.get_version_num() != 4
        || outer.format != FILE_FORMAT
        || outer.v != FILE_V
    {
        return Err(BundleInvalid::Malformed.into());
    }
    let ciphertext = base64url_decode(&outer.ciphertext).ok_or(BundleInvalid::Malformed)?;
    if !(TAG..=outer.scope.max_plaintext_bytes() + TAG).contains(&ciphertext.len()) {
        return Err(BundleInvalid::Malformed.into());
    }
    let key = open_slot(
        std::slice::from_ref(&outer.slot),
        &Unlock::RecoveryCode(code.clone()),
    )?;
    let nonce: [u8; 12] = base64url_decode(&outer.nonce)
        .and_then(|nonce| nonce.try_into().ok())
        .ok_or(BundleInvalid::Malformed)?;
    if let Some(fields) = value.as_object_mut() {
        fields.remove("ciphertext");
    }
    let plain = open(
        key.as_bytes(),
        &nonce,
        &ciphertext,
        &header_aad(&value)?,
        BundleInvalid::Tampered,
    )?;
    if plain.len() > outer.scope.max_plaintext_bytes() {
        return Err(too_large(plain.len(), outer.scope.max_plaintext_bytes()));
    }
    let payload: Value =
        serde_json::from_slice(&plain).map_err(|_| BundleInvalid::DatasetInvalid)?;
    if json_depth(&payload) > FILE_MAX_DEPTH
        || canonical_json(&payload).ok().map(String::into_bytes) != Some(plain)
    {
        return Err(BundleInvalid::DatasetInvalid.into());
    }
    Ok((outer.scope, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct SealedFile {
        bytes: Vec<u8>,
        code: RecoveryCode,
    }

    fn sealed(scope: BackupScope) -> SealedFile {
        let payload = json!({ "identity": "x", "friends": [] });
        let code = RecoveryCode::from_bytes([3; 32]);
        let bytes = seal_file(
            &payload,
            scope,
            &code.wrap_key(),
            &mut BackupRng::seeded([7; 32]),
        )
        .unwrap();
        SealedFile { bytes, code }
    }

    fn outer(file: &SealedFile) -> Value {
        serde_json::from_slice(&file.bytes).unwrap()
    }

    fn reencode(value: &Value) -> Vec<u8> {
        canonical_json(value).unwrap().into_bytes()
    }

    fn invalid(result: Result<(BackupScope, Value), BackupError>) -> BundleInvalid {
        match result {
            Err(BackupError::BundleInvalid(reason)) => reason,
            other => panic!("expected an invalid file, got {other:?}"),
        }
    }

    #[test]
    fn a_file_opens_only_with_its_own_code() {
        let file = sealed(BackupScope::Small);
        let (scope, payload) = open_file(&file.bytes, &file.code).unwrap();
        assert_eq!(scope, BackupScope::Small);
        assert_eq!(payload, json!({ "identity": "x", "friends": [] }));
        let other = RecoveryCode::from_bytes([9; 32]);
        assert!(open_file(&file.bytes, &other).is_err());
        let text = String::from_utf8(file.bytes.clone()).unwrap();
        assert!(!text.contains("identity"));
    }

    #[test]
    fn unknown_versions_tampering_and_noncanonical_bytes_fail_closed() {
        let file = sealed(BackupScope::Small);
        let mut value = outer(&file);
        value["v"] = json!(2);
        assert_eq!(
            invalid(open_file(&reencode(&value), &file.code)),
            BundleInvalid::UnsupportedVersion
        );

        let mut value = outer(&file);
        value["scope"] = json!("full");
        assert_eq!(
            invalid(open_file(&reencode(&value), &file.code)),
            BundleInvalid::Tampered
        );

        let mut value = outer(&file);
        let ciphertext = value["ciphertext"].as_str().unwrap();
        let flipped = if ciphertext.starts_with('A') {
            "B"
        } else {
            "A"
        };
        value["ciphertext"] = json!(format!("{flipped}{}", &ciphertext[1..]));
        assert_eq!(
            invalid(open_file(&reencode(&value), &file.code)),
            BundleInvalid::Tampered
        );

        let mut spaced = file.bytes.clone();
        spaced.push(b' ');
        assert_eq!(
            invalid(open_file(&spaced, &file.code)),
            BundleInvalid::Malformed
        );

        let mut value = outer(&file);
        value["extra"] = json!(true);
        assert_eq!(
            invalid(open_file(&reencode(&value), &file.code)),
            BundleInvalid::Malformed
        );
    }

    #[test]
    fn caps_and_depth_are_enforced_before_sealing() {
        let big = json!({ "text": "x".repeat(BackupScope::Small.max_plaintext_bytes()) });
        let wrap = [5; 32];
        assert!(matches!(
            seal_file(
                &big,
                BackupScope::Small,
                &wrap,
                &mut BackupRng::seeded([1; 32])
            ),
            Err(BackupError::TooLarge { .. })
        ));
        let mut deep = json!(1);
        for _ in 0..FILE_MAX_DEPTH {
            deep = json!([deep]);
        }
        assert!(matches!(
            seal_file(
                &deep,
                BackupScope::Full,
                &wrap,
                &mut BackupRng::seeded([1; 32])
            ),
            Err(BackupError::BundleInvalid(BundleInvalid::DatasetInvalid))
        ));
    }
}
