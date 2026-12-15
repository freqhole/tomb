use std::time::Duration;

use grimoire::federation::transport::{
    AdminMessage, AdminProtocol, EventsClientMsg, EventsProtocol, EventsServerMsg, ADMIN_ALPN,
    EVENTS_ALPN,
};
use grimoire::jobs::job_events::CloseReason;
use grimoire::users::{CreateUserRequest, UpdateUserRequest, UserRole, UserService};
use iroh::endpoint::{presets, Connection, RecvStream, SendStream};
use iroh::protocol::Router;
use iroh::{Endpoint, RelayMode};
use tokio::io::{AsyncBufReadExt, BufReader};

async fn request(conn: &Connection, id: u64) -> AdminMessage {
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let bytes = serde_json::to_vec(&AdminMessage::Request {
        id,
        command: "users_list".to_string(),
        args: serde_json::json!({}),
    })
    .unwrap();
    send.write_all(&bytes).await.unwrap();
    send.finish().unwrap();
    let response = tokio::time::timeout(Duration::from_secs(10), recv.read_to_end(1024 * 1024))
        .await
        .expect("admin response timed out")
        .unwrap();
    serde_json::from_slice(&response).unwrap()
}

fn assert_response(response: AdminMessage, id: u64, allowed: bool) {
    match response {
        AdminMessage::Response {
            id: actual,
            success,
            errors,
            ..
        } => {
            assert_eq!(actual, id);
            assert_eq!(success, allowed, "{errors:?}");
            if !allowed {
                assert!(errors.iter().any(|error| error.error_type == "forbidden"));
            }
        }
        other => panic!("unexpected response: {other:?}"),
    }
}

async fn subscribe(
    conn: &Connection,
    id: u64,
) -> (SendStream, BufReader<RecvStream>, EventsServerMsg) {
    let (mut send, recv) = conn.open_bi().await.unwrap();
    let mut bytes =
        serde_json::to_vec(&EventsClientMsg::SubscribeLibraryAvailability { id }).unwrap();
    bytes.push(b'\n');
    send.write_all(&bytes).await.unwrap();
    let mut reader = BufReader::new(recv);
    let frame = event_frame(&mut reader).await;
    (send, reader, frame)
}

async fn event_frame(reader: &mut BufReader<RecvStream>) -> EventsServerMsg {
    let mut line = String::new();
    let count = tokio::time::timeout(Duration::from_secs(10), reader.read_line(&mut line))
        .await
        .expect("events response timed out")
        .unwrap();
    assert!(count > 0, "events stream ended without a frame");
    serde_json::from_str(&line).unwrap()
}

async fn change_availability(pool: &sqlx::SqlitePool, status: &str) {
    sqlx::query("UPDATE library_source_statez SET status = ? WHERE source_id = 'source'")
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
    grimoire::external_storage::availability_events::refresh(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn admin_requests_and_event_streams_recheck_access_on_existing_connections() {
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
[federation.remote_admin]
enabled = true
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
    let admin = service
        .register_user(&CreateUserRequest {
            username: "remote-admin".to_string(),
            role: Some(UserRole::Admin),
            invite_code: None,
        })
        .await
        .data
        .unwrap();

    let server = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let node_id = client.id().to_string();
    assert!(
        service
            .add_peer_node(&admin.id, &node_id, None)
            .await
            .success
    );
    let legacy_pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(temp.path().join("grimoire.db"))
                .foreign_keys(true),
        )
        .await
        .unwrap();
    sqlx::query("INSERT INTO user_peer_nodez (user_id, node_id, deleted_at) VALUES (?, ?, NULL)")
        .bind(&admin.id)
        .bind(&node_id)
        .execute(&legacy_pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO library_sourcez (id, volume_key, relative_path, last_known_path)
         VALUES ('source', 'volume', '', '/test')",
    )
    .execute(&legacy_pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO library_source_statez (source_id, status, checked_at, changed_at)
         VALUES ('source', 'online', 1, 1)",
    )
    .execute(&legacy_pool)
    .await
    .unwrap();
    let router = Router::builder(server.clone())
        .accept(ADMIN_ALPN, AdminProtocol::new())
        .accept(EVENTS_ALPN, EventsProtocol::new())
        .spawn();
    let conn = tokio::time::timeout(
        Duration::from_secs(10),
        client.connect(server.addr(), ADMIN_ALPN),
    )
    .await
    .expect("admin connection timed out")
    .unwrap();

    assert_response(request(&conn, 1).await, 1, true);
    let events_conn = tokio::time::timeout(
        Duration::from_secs(10),
        client.connect(server.addr(), EVENTS_ALPN),
    )
    .await
    .expect("events connection timed out")
    .unwrap();
    let (_events_send, mut events, initial) = subscribe(&events_conn, 10).await;
    assert!(matches!(
        initial,
        EventsServerMsg::LibraryAvailability { id: 10, .. }
    ));
    change_availability(&legacy_pool, "offline").await;
    assert!(matches!(
        event_frame(&mut events).await,
        EventsServerMsg::LibraryAvailability { id: 10, .. }
    ));

    let (mut pending_send, mut pending_recv) = conn.open_bi().await.unwrap();
    let pending = serde_json::to_vec(&AdminMessage::Request {
        id: 2,
        command: "users_list".into(),
        args: serde_json::json!({}),
    })
    .unwrap();
    pending_send.write_all(&pending).await.unwrap();
    assert!(service.delete_user(&admin.id, &root).await.success);
    let legacy_deleted_at: Option<i64> =
        sqlx::query_scalar("SELECT deleted_at FROM user_peer_nodez WHERE node_id = ?")
            .bind(&node_id)
            .fetch_one(&legacy_pool)
            .await
            .unwrap();
    assert_eq!(legacy_deleted_at, None);
    pending_send.finish().unwrap();
    let bytes = tokio::time::timeout(
        Duration::from_secs(10),
        pending_recv.read_to_end(1024 * 1024),
    )
    .await
    .expect("pending admin response timed out")
    .unwrap();
    assert_response(serde_json::from_slice(&bytes).unwrap(), 2, false);
    assert_response(request(&conn, 3).await, 3, false);
    change_availability(&legacy_pool, "online").await;
    assert!(matches!(
        event_frame(&mut events).await,
        EventsServerMsg::Close {
            id: 10,
            reason: CloseReason::Unauthorized
        }
    ));
    let (_send, _reader, denied) = subscribe(&events_conn, 11).await;
    assert!(matches!(
        denied,
        EventsServerMsg::Close {
            id: 11,
            reason: CloseReason::Unauthorized
        }
    ));

    let deleted_at = service.get_user(&admin.id).await.data.unwrap().deleted_at;
    sqlx::query("UPDATE user_peer_nodez SET deleted_at = ? WHERE node_id = ?")
        .bind(deleted_at)
        .bind(&node_id)
        .execute(&legacy_pool)
        .await
        .unwrap();
    assert!(service.restore_user(&admin.id, &root).await.success);
    let legacy_deleted_at: Option<i64> =
        sqlx::query_scalar("SELECT deleted_at FROM user_peer_nodez WHERE node_id = ?")
            .bind(&node_id)
            .fetch_one(&legacy_pool)
            .await
            .unwrap();
    assert_eq!(legacy_deleted_at, deleted_at);
    assert_response(request(&conn, 4).await, 4, true);
    let (_events_send, mut events, initial) = subscribe(&events_conn, 12).await;
    assert!(matches!(
        initial,
        EventsServerMsg::LibraryAvailability { id: 12, .. }
    ));
    assert!(
        service
            .update_user(
                &admin.id,
                &UpdateUserRequest {
                    role: Some(UserRole::Viewer),
                },
                &root,
            )
            .await
            .success
    );
    assert_response(request(&conn, 5).await, 5, false);
    change_availability(&legacy_pool, "offline").await;
    assert!(matches!(
        event_frame(&mut events).await,
        EventsServerMsg::Close {
            id: 12,
            reason: CloseReason::Unauthorized
        }
    ));
    assert!(
        service
            .update_user(
                &admin.id,
                &UpdateUserRequest {
                    role: Some(UserRole::Admin),
                },
                &root,
            )
            .await
            .success
    );
    assert_response(request(&conn, 6).await, 6, true);
    let (_events_send, mut events, initial) = subscribe(&events_conn, 13).await;
    assert!(matches!(
        initial,
        EventsServerMsg::LibraryAvailability { id: 13, .. }
    ));
    assert!(service.remove_peer_node(&admin.id, &node_id).await.success);
    assert_response(request(&conn, 7).await, 7, false);
    change_availability(&legacy_pool, "online").await;
    assert!(matches!(
        event_frame(&mut events).await,
        EventsServerMsg::Close {
            id: 13,
            reason: CloseReason::Unauthorized
        }
    ));

    sqlx::query(
        "INSERT INTO remotez (remote_id, name, transport, peer_addr)
         VALUES ('remote', 'remote', 'app', ?)",
    )
    .bind(&node_id)
    .execute(&legacy_pool)
    .await
    .unwrap();
    let (_events_send, mut events, initial) = subscribe(&events_conn, 14).await;
    assert!(matches!(
        initial,
        EventsServerMsg::LibraryAvailability { id: 14, .. }
    ));

    let auth_pool = haruspex::sqlite::open(temp.path()).await.unwrap();
    sqlx::query("ALTER TABLE device_nodez RENAME TO unavailable_device_nodez")
        .execute(&auth_pool)
        .await
        .unwrap();
    change_availability(&legacy_pool, "offline").await;
    assert!(matches!(
        event_frame(&mut events).await,
        EventsServerMsg::Close {
            id: 14,
            reason: CloseReason::Unauthorized
        }
    ));
    let (_send, _reader, denied) = subscribe(&events_conn, 15).await;
    assert!(matches!(
        denied,
        EventsServerMsg::Close {
            id: 15,
            reason: CloseReason::Unauthorized
        }
    ));

    conn.close(0u32.into(), b"test complete");
    events_conn.close(0u32.into(), b"test complete");
    router.shutdown().await.unwrap();
    client.close().await;
}
