use sqlx::sqlite::SqlitePoolOptions;

#[tokio::test]
async fn migration_preserves_legacy_rows_as_pending_without_inventing_documents() {
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let mut previous = sqlx::migrate!("./migrations");
    previous.migrations = std::borrow::Cow::Owned(
        previous
            .iter()
            .filter(|migration| migration.version < 15)
            .cloned()
            .collect(),
    );
    previous.run(&pool).await.unwrap();

    sqlx::query(
        "INSERT INTO identityz (id, username, created_at, metadata, deleted_at)
         VALUES ('legacy', 'alice', 12, '{\"existing\":true}', NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO device_nodez (identity_id, node_id, instance_name, created_at, last_seen_at)
         VALUES ('legacy', 'old-device', 'old', 13, 14)",
    )
    .execute(&pool)
    .await
    .unwrap();

    crate::sqlite::migrate(&pool).await.unwrap();
    let head: (i64, String, String) = sqlx::query_as(
        "SELECT rev, digest, status FROM identity_heads WHERE identity_id = 'legacy'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(head, (0, String::new(), "pending".to_string()));
    let identity: (String, i64, String) =
        sqlx::query_as("SELECT username, created_at, metadata FROM identityz WHERE id = 'legacy'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(identity, ("alice".into(), 12, "{\"existing\":true}".into()));
    let device: (String, String, i64, i64) = sqlx::query_as(
        "SELECT node_id, instance_name, created_at, last_seen_at
         FROM device_nodez WHERE identity_id = 'legacy'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(device, ("old-device".into(), "old".into(), 13, 14));
    let documents: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identity_documents")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(documents, 0);

    crate::sqlite::migrate(&pool).await.unwrap();
    let heads: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identity_heads")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(heads, 1);
}

#[tokio::test]
async fn migration_preserves_distinct_same_revision_documents() {
    let pool = crate::sqlite::test_pool().await;
    sqlx::query("INSERT INTO identityz (id, created_at) VALUES ('legacy', 1)")
        .execute(&pool)
        .await
        .unwrap();
    for digest in ["first", "second"] {
        sqlx::query(
            "INSERT INTO identity_documents
             (identity_id, rev, digest, previous, v, payload, signature, admission, received_at)
             VALUES ('legacy', 1, ?1, NULL, 1, '{}', 'signature', 'unadmitted', 2)",
        )
        .bind(digest)
        .execute(&pool)
        .await
        .unwrap();
    }
    let duplicate = sqlx::query(
        "INSERT INTO identity_documents
         (identity_id, rev, digest, previous, v, payload, signature, admission, received_at)
         VALUES ('legacy', 1, 'first', NULL, 1, '{}', 'signature', 'unadmitted', 2)",
    )
    .execute(&pool)
    .await;
    assert!(duplicate.is_err());
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM identity_documents WHERE identity_id = 'legacy' AND rev = 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 2);
}
