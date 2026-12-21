use super::super::*;
use crate::sqlite::test_pool;
use crate::testing::conformance::social_versions::{run_friend_versions, StoredRows};

#[async_trait]
impl StoredRows for SqliteFriendStore {
    async fn seed(&self, edge: &FriendEdge) {
        let mut current = edge.clone();
        current.v = crate::record::SUPPORTED_RECORD_V;
        self.upsert_edge(current).await.unwrap();
        sqlx::query("UPDATE friendz SET v = ? WHERE record_id = ?")
            .bind(edge.v)
            .bind(&edge.record_id)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn stored(&self, id: &str) -> Option<(u64, Option<i64>, u32)> {
        let row: Option<(i64, Option<i64>, u32)> =
            sqlx::query_as("SELECT rev, deleted_at, v FROM friendz WHERE record_id = ?")
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .unwrap();
        row.map(|(rev, deleted_at, v)| (u64::try_from(rev).unwrap(), deleted_at, v))
    }
}

#[tokio::test]
async fn sqlite_friend_versions() {
    let store = SqliteFriendStore::new(test_pool().await);
    run_friend_versions(&store, &store).await;
}
