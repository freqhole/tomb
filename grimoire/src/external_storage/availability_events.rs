//! latest committed library revision, shared by push subscriptions and API responses.

use crate::jobs::job_events::CloseReason;
use crate::GrimoireResult;
use futures_util::{stream, stream::BoxStream, StreamExt};
use sqlx::SqlitePool;
use std::sync::LazyLock;
use tokio::sync::{watch, Mutex};

static REVISIONS: LazyLock<watch::Sender<Option<String>>> =
    LazyLock::new(|| watch::channel(None).0);
static REFRESH: Mutex<()> = Mutex::const_new(());

fn publish(sender: &watch::Sender<Option<String>>, revision: String) {
    sender.send_if_modified(|current| {
        if current.as_ref() == Some(&revision) {
            return false;
        }
        *current = Some(revision);
        true
    });
}

/// also reads on ordinary requests: missed notifications and changes made by
/// another process are repaired without a client polling timer.
pub async fn refresh(pool: &SqlitePool) -> GrimoireResult<String> {
    let _guard = REFRESH.lock().await;
    refresh_revision(pool, &REVISIONS).await
}

async fn refresh_revision(
    pool: &SqlitePool,
    sender: &watch::Sender<Option<String>>,
) -> GrimoireResult<String> {
    let revision = super::availability::revision(pool).await?;
    publish(sender, revision.clone());
    Ok(revision)
}

pub async fn subscribe() -> GrimoireResult<BoxStream<'static, Result<String, CloseReason>>> {
    let receiver = REVISIONS.subscribe();
    let pool = crate::database::connect().await?;
    refresh(&pool).await?;
    Ok(revisions(receiver).boxed())
}

fn revisions(
    receiver: watch::Receiver<Option<String>>,
) -> impl futures_util::Stream<Item = Result<String, CloseReason>> + Send {
    stream::unfold((receiver, true), |(mut receiver, initial)| async move {
        if !initial && receiver.changed().await.is_err() {
            return None;
        }
        let revision = receiver.borrow_and_update().clone()?;
        Some((Ok(revision), (receiver, false)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn snapshots_latest_state_and_only_publishes_changes() {
        let (sender, receiver) = watch::channel(None);
        publish(&sender, "first".into());
        let mut stream = revisions(receiver).boxed();
        assert_eq!(stream.next().await.unwrap().unwrap(), "first");
        publish(&sender, "first".into());
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), stream.next())
                .await
                .is_err()
        );
        publish(&sender, "second".into());
        publish(&sender, "third".into());
        assert_eq!(stream.next().await.unwrap().unwrap(), "third");
    }

    #[tokio::test]
    async fn changes_during_subscription_setup_are_in_the_snapshot() {
        let (sender, receiver) = watch::channel(None);
        publish(&sender, "before".into());
        publish(&sender, "after".into());
        let mut stream = revisions(receiver).boxed();
        assert_eq!(stream.next().await.unwrap().unwrap(), "after");
        assert!(!sender.subscribe().has_changed().unwrap());
    }

    #[tokio::test]
    async fn only_committed_semantic_changes_notify_readers() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        crate::database::run_schema_migrations(&pool).await.unwrap();
        sqlx::query!(
            "INSERT INTO library_sourcez (id, volume_key, relative_path, last_known_path)
                     VALUES ('source', 'uuid', '', '/mnt/disk')"
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query!(
            "INSERT INTO library_source_statez (source_id, status, checked_at, changed_at)
                     VALUES ('source', 'online', 1, 1)"
        )
        .execute(&pool)
        .await
        .unwrap();
        let (sender, mut receiver) = watch::channel(None);
        let initial = refresh_revision(&pool, &sender).await.unwrap();
        receiver.borrow_and_update();

        sqlx::query!("UPDATE library_source_statez SET checked_at = 2")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(refresh_revision(&pool, &sender).await.unwrap(), initial);
        assert!(!receiver.has_changed().unwrap());

        let mut transaction = pool.begin().await.unwrap();
        sqlx::query!("UPDATE library_source_statez SET status = 'offline'")
            .execute(&mut *transaction)
            .await
            .unwrap();
        transaction.rollback().await.unwrap();
        assert_eq!(refresh_revision(&pool, &sender).await.unwrap(), initial);
        assert!(!receiver.has_changed().unwrap());

        sqlx::query!("UPDATE library_source_statez SET status = 'offline'")
            .execute(&pool)
            .await
            .unwrap();
        let updated = refresh_revision(&pool, &sender).await.unwrap();
        assert_ne!(updated, initial);
        assert!(receiver.has_changed().unwrap());
        assert_eq!(receiver.borrow_and_update().as_ref(), Some(&updated));
    }
}
