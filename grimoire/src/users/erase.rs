use crate::database;
use crate::federation::accounts::require_identity_id;
use crate::users::models::{AuthError, AuthResult};
use haruspex::identity::IdentityStore;

/// open haruspex's identity store, the same way every other haruspex-
/// backed store in this crate reports a connection failure.
async fn identity_store() -> AuthResult<haruspex::identity::sqlite::SqliteIdentityStore> {
    let pool = database::connect_haruspex().await?;
    Ok(haruspex::identity::sqlite::SqliteIdentityStore::new(pool))
}

/// remove everything grimoire holds about an account, then the account:
/// the erase step of a hard delete whose checks already passed.
pub async fn erase_user(user_id: &str) -> Result<(), AuthError> {
    hard_delete_user(user_id).await
}

/// permanently delete an account, preserving nullable play history.
/// the app rows and the identity are removed by separate transactions;
/// a failure after the first commits requires reconciliation.
pub async fn hard_delete_user(user_id: &str) -> AuthResult<()> {
    let identity_id = require_identity_id(user_id)?;
    let pool = database::connect().await?;
    let mut tx = pool.begin().await?;

    // null out nullable references to preserve history rows
    sqlx::query!(
        "UPDATE media_eventz SET user_id = NULL WHERE user_id = ?",
        user_id
    )
    .execute(&mut *tx)
    .await?;

    sqlx::query!(
        "UPDATE play_eventz SET user_id = NULL WHERE user_id = ?",
        user_id
    )
    .execute(&mut *tx)
    .await?;

    sqlx::query!(
        "UPDATE music_play_eventz SET user_id = NULL WHERE user_id = ?",
        user_id
    )
    .execute(&mut *tx)
    .await?;

    sqlx::query!(
        "UPDATE feed_eventz SET updated_by_user_id = NULL WHERE updated_by_user_id = ?",
        user_id
    )
    .execute(&mut *tx)
    .await?;

    // delete rows whose required reference points at this user
    sqlx::query!(
        "DELETE FROM feed_eventz WHERE created_by_user_id = ?",
        user_id
    )
    .execute(&mut *tx)
    .await?;

    // nothing cascades from the account any more. boxed: a large future
    // here would grow every admin dispatch caller's stack in debug builds.
    Box::pin(delete_account_owned_rows(&mut tx, user_id)).await?;

    tx.commit().await?;

    // the identity, its devices, credentials, api key and grants.
    identity_store()
        .await?
        .hard_delete_identity(identity_id)
        .await?;

    Ok(())
}

/// remove the rows that used to cascade from the account. playback sessions go
/// last because feed events reference them (and cascade from them).
async fn delete_account_owned_rows(
    tx: &mut sqlx::SqliteConnection,
    user_id: &str,
) -> sqlx::Result<()> {
    sqlx::query!("DELETE FROM user_favoritez WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM user_ratingz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM listen_sessionz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM playback_progressz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query!("DELETE FROM playback_sessionz WHERE user_id = ?", user_id)
        .execute(&mut *tx)
        .await?;
    Ok(())
}
