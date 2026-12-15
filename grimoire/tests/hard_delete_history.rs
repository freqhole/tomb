use grimoire::users::{CreateUserRequest, UserRole, UserService};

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

    let result = service.hard_delete_user(&user.id, &root).await;
    assert!(result.success, "{:?}", result.errors);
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
