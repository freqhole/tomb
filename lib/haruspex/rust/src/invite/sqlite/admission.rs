//! the admission ledger and the host's sealing keys (migration 0031). the ledger decision itself
//! is the pure rule in `relay::admission::ledger`; this module only reads and writes rows on a
//! caller's connection, so a redemption and its ledger row commit in one transaction.

use sqlx::SqliteConnection;

use crate::{
    acl::{AdmissionClaim, AdmissionEntry, AdmissionHostKey},
    error::StoreError,
    identity::PeerKey,
};

pub(crate) async fn entry_on(
    connection: &mut SqliteConnection,
    claim: &AdmissionClaim,
) -> Result<Option<AdmissionEntry>, StoreError> {
    let row: Option<(String, i64, String)> = sqlx::query_as(
        "SELECT fingerprint, full_text, outcome FROM admission_ledger
         WHERE app = ?1 AND applicant = ?2 AND op = ?3 AND request_id = ?4",
    )
    .bind(&claim.app)
    .bind(applicant(claim)?)
    .bind(claim.op)
    .bind(&claim.request_id)
    .fetch_optional(&mut *connection)
    .await?;
    Ok(row.map(|(fingerprint, full, outcome)| AdmissionEntry {
        fingerprint,
        full: full != 0,
        outcome,
    }))
}

/// inserts a new row, or marks the same request full; a different request under the key or a
/// saved outcome is never overwritten.
pub(crate) async fn record_on(
    connection: &mut SqliteConnection,
    claim: &AdmissionClaim,
    outcome: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO admission_ledger
           (app, applicant, op, request_id, fingerprint, full_text, outcome, deadline_ms,
            created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (app, applicant, op, request_id) DO UPDATE
           SET full_text = MAX(full_text, excluded.full_text)
           WHERE fingerprint = excluded.fingerprint",
    )
    .bind(&claim.app)
    .bind(applicant(claim)?)
    .bind(claim.op)
    .bind(&claim.request_id)
    .bind(&claim.fingerprint)
    .bind(i64::from(claim.full))
    .bind(outcome)
    .bind(claim.deadline_ms)
    .bind(now_ms)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

fn applicant(claim: &AdmissionClaim) -> Result<String, StoreError> {
    claim
        .applicant
        .canonical_text()
        .map_err(|_| StoreError::Conflict("invalid applicant key".into()))
}

type KeyRow = (
    String,
    i64,
    String,
    Vec<u8>,
    Vec<u8>,
    Option<String>,
    Option<String>,
    i64,
    i64,
);

pub(crate) async fn current_key_on(
    connection: &mut SqliteConnection,
    app: &str,
) -> Result<Option<AdmissionHostKey>, StoreError> {
    let row: Option<KeyRow> = sqlx::query_as(
        "SELECT app, generation, suite, public_key, private_key, relay_app, relay_key,
                created_at_ms, valid_until_ms
         FROM admission_host_keys WHERE app = ?1 AND retired_at_ms IS NULL",
    )
    .bind(app)
    .fetch_optional(&mut *connection)
    .await?;
    let Some((app, generation, suite, public_key, private_key, relay_app, relay_key, at, until)) =
        row
    else {
        return Ok(None);
    };
    let relay_key = relay_key
        .map(|key| PeerKey::parse(&key))
        .transpose()
        .map_err(|_| StoreError::Conflict("invalid relay key".into()))?;
    Ok(Some(AdmissionHostKey {
        app,
        generation,
        suite,
        public_key,
        private_key,
        relay_app,
        relay_key,
        created_at_ms: at,
        valid_until_ms: until,
    }))
}

/// retires the current generation and inserts `key` above every earlier one.
pub(crate) async fn rotate_on(
    connection: &mut SqliteConnection,
    key: &AdmissionHostKey,
    now_ms: i64,
) -> Result<(), StoreError> {
    let highest: Option<i64> =
        sqlx::query_scalar("SELECT MAX(generation) FROM admission_host_keys WHERE app = ?1")
            .bind(&key.app)
            .fetch_one(&mut *connection)
            .await?;
    if highest.is_some_and(|highest| key.generation <= highest) || key.generation < 1 {
        return Err(StoreError::Conflict("admission key generation".into()));
    }
    // a retired key never opens again: drop its private half now.
    sqlx::query(
        "UPDATE admission_host_keys SET retired_at_ms = ?2, private_key = x''
         WHERE app = ?1 AND retired_at_ms IS NULL",
    )
    .bind(&key.app)
    .bind(now_ms)
    .execute(&mut *connection)
    .await?;
    let relay_key = key
        .relay_key
        .as_ref()
        .map(PeerKey::canonical_text)
        .transpose()
        .map_err(|_| StoreError::Conflict("invalid relay key".into()))?;
    sqlx::query(
        "INSERT INTO admission_host_keys
           (app, generation, suite, public_key, private_key, relay_app, relay_key, created_at_ms,
            valid_until_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )
    .bind(&key.app)
    .bind(key.generation)
    .bind(&key.suite)
    .bind(&key.public_key)
    .bind(&key.private_key)
    .bind(&key.relay_app)
    .bind(relay_key)
    .bind(key.created_at_ms)
    .bind(key.valid_until_ms)
    .execute(&mut *connection)
    .await?;
    Ok(())
}
