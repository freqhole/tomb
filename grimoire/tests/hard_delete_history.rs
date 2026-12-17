use grimoire::users::{CreateUserRequest, UserRole, UserService};

fn grimoire_sql(table: &str) -> sqlx::AssertSqlSafe<String> {
    sqlx::AssertSqlSafe(format!("SELECT user_id FROM {table}"))
}

#[tokio::test]
async fn hard_delete_preserves_play_history_without_the_deleted_user() {
    let temp = tempfile::tempdir().unwrap();
    let config = format!(
        r#"data_dir = "{}"
[database]
filename = "grimoire.db"
[media]
max_fs_file_size = 104857600
supported_audio_formats = ["mp3", "flac"]
[musicbrainz]
enabled = false
[logging]
level = "warn"
"#,
        temp.path().display()
    );
    let config_path = temp.path().join("freqhole-config.toml");
    std::fs::write(&config_path, config).unwrap();
    std::fs::write(temp.path().join("grimoire.db"), b"").unwrap();
    grimoire::config::init_config(Some(config_path)).unwrap();
    grimoire::database::run_migrations().await.unwrap();

    let service = UserService::new();
    let root = service.bootstrap_root_user("freqroot").await.data.unwrap();
    let user = service
        .register_user(&CreateUserRequest {
            username: "alice".into(),
            role: Some(UserRole::Viewer),
            invite_code: None,
        })
        .await
        .data
        .unwrap();
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(temp.path().join("grimoire.db"))
        .foreign_keys(true);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    for query in [
        "INSERT INTO music_play_eventz (id, user_id) VALUES ('alice', ?1), ('root', ?2)",
        "INSERT INTO play_eventz (id, user_id) VALUES ('alice', ?1), ('root', ?2)",
    ] {
        sqlx::query(query)
            .bind(&user.id)
            .bind(&root.id)
            .execute(&pool)
            .await
            .unwrap();
    }

    for query in [
        "INSERT INTO user_favoritez (user_id, target_type, target_id) VALUES (?1, 'song', 'a'), (?2, 'song', 'a')",
        "INSERT INTO user_ratingz (user_id, target_type, target_id, rating) VALUES (?1, 'song', 'a', 4), (?2, 'song', 'a', 4)",
        "INSERT INTO listen_sessionz (user_id, session_type, label) VALUES (?1, 'song', 'l'), (?2, 'song', 'l')",
        "INSERT INTO playback_progressz (user_id, entity_type, entity_id) VALUES (?1, 'song', 'a'), (?2, 'song', 'a')",
        "INSERT INTO playback_sessionz (user_id, session_type, label) VALUES (?1, 'song', 'l'), (?2, 'song', 'l')",
    ] {
        sqlx::query(query)
            .bind(&user.id)
            .bind(&root.id)
            .execute(&pool)
            .await
            .unwrap();
    }

    let caller = grimoire::offal::Caller::new(&root.id, &root.username, root.role);
    let result = grimoire::admin_dispatch::handle(
        "users_hard_delete",
        serde_json::json!({ "user_id": user.id }),
        &caller,
    )
    .await;
    assert!(result.success, "{:?}", result.errors);
    // the account foreign keys are gone, so the delete itself must remove
    // the user's rows and leave everyone else's alone
    for table in [
        "user_favoritez",
        "user_ratingz",
        "listen_sessionz",
        "playback_progressz",
        "playback_sessionz",
    ] {
        let owners: Vec<String> = sqlx::query_scalar(grimoire_sql(table))
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(owners, vec![root.id.clone()], "{table}");
    }
    for query in [
        "SELECT id, user_id FROM music_play_eventz ORDER BY id",
        "SELECT id, user_id FROM play_eventz ORDER BY id",
    ] {
        let rows: Vec<(String, Option<String>)> =
            sqlx::query_as(query).fetch_all(&pool).await.unwrap();
        assert_eq!(
            rows,
            vec![
                ("alice".into(), None),
                ("root".into(), Some(root.id.clone()))
            ]
        );
    }
}
