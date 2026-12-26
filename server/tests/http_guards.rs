//! http-level guard tests for the axum server.
//!
//! runs the real router assembled from `server::routes::build_router` through
//! `tower::ServiceExt::oneshot` (no bound network port) against a freshly
//! provisioned grimoire instance (temp data dir, real migrations, real
//! users). these are characterization tests: they pin the CURRENT observed
//! behavior of `require_auth`, range-request blob streaming, webauthn
//! error paths, and admin_dispatch routing, so a later refactor can't
//! silently change any of it without a test failing.
//!
//! everything in this file shares one lazily-built app (config + db +
//! migrations + users are expensive to set up), guarded by `LazyLock` so it
//! only runs once no matter how many tests in this binary use it.

use axum::{
    body::Body,
    extract::Extension,
    http::{header, Request, StatusCode},
    response::IntoResponse,
    Router,
};
use http_body_util::BodyExt;
use reliquary::blobz::{BlobStore, NewBlobMeta, SqliteBlobStore};
use tokio::sync::OnceCell;
use tower::ServiceExt;
use tower_sessions::SessionManagerLayer;

use grimoire::media_blobz::{create_media_blob, CreateMediaBlobRequest};
use grimoire::setup::{ScanDir, SetupConfig, SetupService};
use grimoire::users::{CreateUserRequest, User, UserRole};

use server::state::AppState;

/// run one admin command as `user`.
async fn admin(
    user: &User,
    command: &str,
    args: serde_json::Value,
) -> grimoire::GrimoireResponse<serde_json::Value> {
    let caller = grimoire::offal::Caller::new(&user.id, &user.username, user.role);
    grimoire::admin_dispatch::handle(command, args, &caller).await
}

/// an account soft-deletes itself.
async fn delete_self(pool: &sqlx::SqlitePool, user: &User) -> bool {
    sqlx::query("UPDATE identityz SET deleted_at = 1000 WHERE username = ?1")
        .bind(&user.username)
        .execute(pool)
        .await
        .map(|done| done.rows_affected() == 1)
        .unwrap_or(false)
}

/// api keys for the three role tiers created once for this test binary.
struct TestUsers {
    admin_api_key: String,
    member_api_key: String,
    viewer_api_key: String,
}

/// everything a guard test needs: a fully-assembled router (no bound port,
/// used via `oneshot`) plus the credentials/fixtures tests exercise it with.
struct TestApp {
    router: Router,
    users: TestUsers,
    /// id of a real media blob (backed by a real file on disk) for the
    /// range-request test.
    blob_id: String,
    blob_bytes: Vec<u8>,
    /// id of a media blob whose bytes live only in reliquary (no
    /// `local_path`, no grimoire `blob_data` row) - exercises the
    /// path-resolving reliquary fallback in `stream_blob_handler`.
    reliquary_blob_id: String,
    reliquary_blob_bytes: Vec<u8>,
    /// keeps the temp data dir alive for the lifetime of the test binary.
    _tempdir: tempfile::TempDir,
}

static APP: OnceCell<TestApp> = OnceCell::const_new();

/// get (and, on first call, build) the shared test app. every test awaits
/// this first so setup runs exactly once regardless of test order/thread.
async fn app() -> &'static TestApp {
    APP.get_or_init(build_test_app).await
}

async fn auth_test_pool(app: &TestApp) -> sqlx::SqlitePool {
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(app._tempdir.path().join("data").join("haruspex.db"))
        .foreign_keys(true)
        .busy_timeout(std::time::Duration::from_secs(5));
    sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap()
}

#[tokio::test]
async fn concurrent_api_key_ensure_preserves_the_issued_key() {
    let _ = app().await;
    let mut user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "api-key-ensure".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    assert!(
        grimoire::users::api_keys::generate_api_key(&user.id)
            .await
            .success
    );
    assert!(
        grimoire::users::api_keys::revoke_api_key(&user.id)
            .await
            .success
    );
    user.api_key = Some("stale-legacy-key".to_string());

    let (first, second) = tokio::join!(
        grimoire::users::api_keys::ensure_api_key(user.clone()),
        grimoire::users::api_keys::ensure_api_key(user.clone()),
    );
    assert!(first.success, "{:?}", first.errors);
    assert!(second.success, "{:?}", second.errors);
    let first = first.data.unwrap().api_key;
    let second = second.data.unwrap().api_key;
    assert_ne!(
        first.is_some(),
        second.is_some(),
        "expected one newly issued key"
    );
    let key = first.or(second).unwrap();
    let resolved = grimoire::users::lookup::get_user_by_api_key(&key)
        .await
        .data
        .unwrap();
    assert_eq!(resolved.id, user.id);
    assert!(
        grimoire::users::api_keys::ensure_api_key(user)
            .await
            .success
    );
    assert!(
        grimoire::users::lookup::get_user_by_api_key(&key)
            .await
            .success
    );
}

#[tokio::test]
async fn api_key_lifecycle_reports_shared_store_state_on_both_handlers() {
    let _ = app().await;
    let user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "api-key-lifecycle".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let caller = grimoire::offal::Caller::new(&user.id, &user.username, user.role);
    let auth_user = server::auth::middleware::AuthenticatedUser {
        user_id: user.id.clone(),
        username: user.username.clone(),
        role: user.role,
    };

    assert!(
        !grimoire::users::api_keys::api_key_status(&user.id)
            .await
            .data
            .unwrap()
            .has_api_key
    );
    let first = grimoire::users::api_keys::generate_api_key(&user.id)
        .await
        .data
        .unwrap()
        .api_key
        .unwrap();
    let offal =
        grimoire::offal::auth::users::api_key_status(&caller, serde_json::Value::Null).await;
    let offal_data = offal.data.unwrap();
    assert_eq!(offal_data["has_api_key"], true);
    assert!(offal_data["api_key_preview"].is_null());

    let response = server::auth::handlers::api_key_status(Extension(auth_user.clone()))
        .await
        .unwrap()
        .into_response();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status["has_api_key"], true);
    assert!(status.get("api_key_preview").is_none());

    let second = grimoire::users::api_keys::generate_api_key(&user.id)
        .await
        .data
        .unwrap()
        .api_key
        .unwrap();
    assert!(
        !grimoire::users::lookup::get_user_by_api_key(&first)
            .await
            .success
    );
    assert!(
        grimoire::users::lookup::get_user_by_api_key(&second)
            .await
            .success
    );
    assert!(
        grimoire::users::api_keys::revoke_api_key(&user.id)
            .await
            .success
    );
    assert!(
        !grimoire::users::api_keys::api_key_status(&user.id)
            .await
            .data
            .unwrap()
            .has_api_key
    );
    assert!(
        !grimoire::users::lookup::get_user_by_api_key(&second)
            .await
            .success
    );
    let offal =
        grimoire::offal::auth::users::api_key_status(&caller, serde_json::Value::Null).await;
    assert_eq!(offal.data.unwrap()["has_api_key"], false);
    let response = server::auth::handlers::api_key_status(Extension(auth_user))
        .await
        .unwrap()
        .into_response();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status["has_api_key"], false);
}

/// build a fresh grimoire instance (config, migrations, users) and the
/// equivalent of `server::start_server`'s router assembly, minus the parts
/// that don't matter for these tests (tcp bind, cors, compression, tracing).
async fn build_test_app() -> TestApp {
    let tempdir = tempfile::tempdir().expect("create temp dir for test grimoire instance");
    let data_dir = tempdir.path().join("data");
    let config_path = tempdir.path().join("freqhole-config.toml");

    let setup_config = SetupConfig {
        existing_data_confirmation: None,
        config_path,
        data_dir,
        server_name: "test-server".to_string(),
        server_port: 0,
        description: None,
        image_path: None,
        admin_username: Some("test-admin".to_string()),
        generate_api_key: true,
        generate_invite_code: false,
        control_socket_enabled: false,
        ytdlp_available: false,
        fetch_music_dir: None,
        initial_scan_dirs: Vec::<ScanDir>::new(),
        allowed_origins: Some(vec!["http://localhost:1420".to_string()]),
        ffmpeg_path: None,
        ffprobe_path: None,
        ytdlp_path: None,
        server_enabled: Some(true),
        federation_enabled: Some(false),
        knocking_enabled: Some(false),
        remote_admin_enabled: Some(false),
        radio_enabled: Some(false),
        fetch_music_enabled: Some(false),
    };

    let result = SetupService::new().run_setup(setup_config).await;
    assert!(
        result.success,
        "test grimoire setup failed: {:?}",
        result.errors
    );
    let admin_api_key = result
        .api_key
        .expect("admin api key generated during setup");

    // member + viewer users - `register_user` allows `invite_code: None`,
    // the same path setup's own admin-user bootstrap above takes.
    let member = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "test-member".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .expect("create member user");
    let member_api_key = grimoire::users::api_keys::generate_api_key(&member.id)
        .await
        .data
        .and_then(|u| u.api_key)
        .expect("generate member api key");

    let viewer = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "test-viewer".to_string(),
        role: Some(UserRole::Viewer),
        invite_code: None,
    })
    .await
    .data
    .expect("create viewer user");
    let viewer_api_key = grimoire::users::api_keys::generate_api_key(&viewer.id)
        .await
        .data
        .and_then(|u| u.api_key)
        .expect("generate viewer api key");

    // a real file on disk, registered as a media blob, for the range test.
    let blob_bytes: Vec<u8> = (0u8..=255).cycle().take(4096).collect();
    let blob_path = tempdir.path().join("test-blob.bin");
    std::fs::write(&blob_path, &blob_bytes).expect("write test blob file");

    let blob = create_media_blob(CreateMediaBlobRequest {
        size: Some(blob_bytes.len() as i64),
        mime: Some("application/octet-stream".to_string()),
        source_client_id: None,
        local_path: Some(blob_path.display().to_string()),
        filename: Some("test-blob.bin".to_string()),
        parent_blob_id: None,
        blob_type: None,
        metadata: serde_json::Value::Null,
        created_by: None,
        data: None,
        width: None,
        height: None,
        blake3: None,
        delete_duplicate_local_path: false,
    })
    .await
    .expect("create test media blob");

    let config = grimoire::config::get_config();

    // a second media_blobz row whose bytes exist ONLY in reliquary - no
    // local_path, no grimoire blob_data row - to exercise the path-based
    // reliquary fallback in `stream_blob_handler`.
    let reliquary_blob_bytes: Vec<u8> = (0u8..=255).rev().cycle().take(64).collect();
    let reliquary_blob = create_media_blob(CreateMediaBlobRequest {
        size: Some(reliquary_blob_bytes.len() as i64),
        mime: Some("application/octet-stream".to_string()),
        source_client_id: None,
        local_path: None,
        filename: Some("reliquary-only-blob.bin".to_string()),
        parent_blob_id: None,
        blob_type: None,
        metadata: serde_json::Value::Null,
        created_by: None,
        data: None,
        width: None,
        height: None,
        blake3: None,
        delete_duplicate_local_path: false,
    })
    .await
    .expect("create reliquary-only media blob row");

    let reliquary_pool = reliquary::db::open_at(&config.reliquary_db_path())
        .await
        .expect("open reliquary database");
    let reliquary_store = SqliteBlobStore::new(reliquary_pool.clone(), &config.data_dir);
    let reliquary_record = reliquary_store
        .insert(&reliquary_blob_bytes, NewBlobMeta::default())
        .await
        .expect("insert bytes into reliquary");
    sqlx::query("UPDATE blobz SET old_grimoire_id = ? WHERE blake3 = ?")
        .bind(&reliquary_blob.id)
        .bind(&reliquary_record.blake3)
        .execute(&reliquary_pool)
        .await
        .expect("set old_grimoire_id on reliquary row");
    let session_store = grimoire::sessions::init_session_store()
        .await
        .expect("init session store");
    let state = AppState::new(config, session_store.clone());

    let max_upload_bytes = state.config.media.max_fs_file_size;
    let router = server::routes::build_router(max_upload_bytes)
        .layer(Extension(state.clone()))
        .layer(SessionManagerLayer::new(session_store))
        .with_state(state);

    TestApp {
        router,
        users: TestUsers {
            admin_api_key,
            member_api_key,
            viewer_api_key,
        },
        blob_id: blob.id,
        blob_bytes,
        reliquary_blob_id: reliquary_blob.id,
        reliquary_blob_bytes,
        _tempdir: tempdir,
    }
}

fn bearer(api_key: &str) -> String {
    format!("Bearer {}", api_key)
}

// ============================================================================
// require_auth: unauthenticated / insufficient role / sufficient role
//
// route: POST /api/taxonomy/kinds/create (RouteAuth::Role(Admin)). the
// admin-vs-viewer split is enforced by the central role check in
// grimoire's offal dispatch (not by require_auth itself, which only
// authenticates); require_auth is what turns "no credentials at all" into
// 401 before dispatch ever runs.
// ============================================================================

fn create_taxon_kind_body(slug: &str) -> String {
    serde_json::json!({ "slug": slug, "label": "test guard kind" }).to_string()
}

#[tokio::test]
async fn deleted_account_sessions_are_denied_until_restored() {
    use axum::{middleware, routing::get};
    use server::auth::middleware::{optional_auth, require_auth, AuthenticatedUser};
    use tower_sessions::Session;

    let app = app().await;
    let root = grimoire::users::lookup::get_first_root_user()
        .await
        .data
        .unwrap();
    let user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "session-soft-delete".into(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    assert!(
        grimoire::users::api_keys::generate_api_key(&user.id)
            .await
            .success
    );
    let login_user = user.clone();
    let session_store = grimoire::sessions::init_session_store().await.unwrap();
    let router = Router::new()
        .route(
            "/login",
            get(move |session: Session| {
                let user = login_user.clone();
                async move {
                    server::auth::session::save_session(
                        &session,
                        &user.id,
                        &user.username,
                        &user.role.to_string(),
                    )
                    .await
                    .unwrap();
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/required",
            get(|| async { StatusCode::OK }).route_layer(middleware::from_fn(require_auth)),
        )
        .route(
            "/optional",
            get(|user: Option<Extension<AuthenticatedUser>>| async move {
                if user.is_some() {
                    "authenticated"
                } else {
                    "anonymous"
                }
            })
            .route_layer(middleware::from_fn(optional_auth)),
        )
        .layer(SessionManagerLayer::new(session_store).with_secure(false));

    let login = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/login")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = login.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let request = |path| {
        Request::builder()
            .uri(path)
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        router
            .clone()
            .oneshot(request("/required"))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let identity_pool = auth_test_pool(app).await;
    sqlx::query("UPDATE identityz SET deleted_at = 1 WHERE username = ?")
        .bind(&user.username)
        .execute(&identity_pool)
        .await
        .unwrap();
    assert_eq!(
        router
            .clone()
            .oneshot(request("/required"))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let response = router.clone().oneshot(request("/optional")).await.unwrap();
    assert_eq!(
        response.into_body().collect().await.unwrap().to_bytes(),
        "anonymous"
    );
    sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE username = ?")
        .bind(&user.username)
        .execute(&identity_pool)
        .await
        .unwrap();
    assert!(
        admin(
            &root,
            "users_delete",
            serde_json::json!({ "user_id": user.id })
        )
        .await
        .success
    );
    assert_eq!(
        router
            .clone()
            .oneshot(request("/required"))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let response = router.clone().oneshot(request("/optional")).await.unwrap();
    assert_eq!(
        response.into_body().collect().await.unwrap().to_bytes(),
        "anonymous"
    );
    assert!(
        admin(
            &root,
            "users_restore",
            serde_json::json!({ "user_id": user.id })
        )
        .await
        .success
    );
    assert_eq!(
        router.oneshot(request("/required")).await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn require_auth_rejects_unauthenticated_request() {
    let app = app().await;
    let req = Request::builder()
        .method("POST")
        .uri("/api/taxonomy/kinds/create")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(create_taxon_kind_body("guard-unauth")))
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn require_auth_rejects_authenticated_insufficient_role() {
    let app = app().await;
    let req = Request::builder()
        .method("POST")
        .uri("/api/taxonomy/kinds/create")
        .header(header::AUTHORIZATION, bearer(&app.users.viewer_api_key))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(create_taxon_kind_body("guard-viewer")))
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn require_auth_allows_authenticated_sufficient_role() {
    let app = app().await;
    let req = Request::builder()
        .method("POST")
        .uri("/api/taxonomy/kinds/create")
        .header(header::AUTHORIZATION, bearer(&app.users.admin_api_key))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(create_taxon_kind_body("guard-admin")))
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

// ============================================================================
// range requests: GET /api/blobs/{id} with a Range header
// ============================================================================

#[tokio::test]
async fn range_request_returns_partial_content_with_content_range() {
    let app = app().await;
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/blobs/{}", app.blob_id))
        .header(header::AUTHORIZATION, bearer(&app.users.member_api_key))
        .header(header::RANGE, "bytes=10-19")
        .body(Body::empty())
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);

    let content_range = resp
        .headers()
        .get(header::CONTENT_RANGE)
        .expect("Content-Range header present")
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(
        content_range,
        format!("bytes 10-19/{}", app.blob_bytes.len())
    );

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.as_ref(), &app.blob_bytes[10..20]);
}

/// a blob whose bytes live only in reliquary (no `local_path`, no grimoire
/// `blob_data` row) must still serve a real range request: `stream_blob_handler`
/// resolves reliquary's path via `get_media_blob_stream_source` and streams
/// straight from that file, rather than loading the whole blob into memory.
#[tokio::test]
async fn range_request_against_reliquary_only_blob_returns_partial_content() {
    let app = app().await;
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/blobs/{}", app.reliquary_blob_id))
        .header(header::AUTHORIZATION, bearer(&app.users.member_api_key))
        .header(header::RANGE, "bytes=2-5")
        .body(Body::empty())
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);

    let content_range = resp
        .headers()
        .get(header::CONTENT_RANGE)
        .expect("Content-Range header present")
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(
        content_range,
        format!("bytes 2-5/{}", app.reliquary_blob_bytes.len())
    );

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.as_ref(), &app.reliquary_blob_bytes[2..6]);
}

// ============================================================================
// webauthn error-path pins
// ============================================================================

const ALLOWED_ORIGIN: &str = "http://localhost:1420";

#[tokio::test]
async fn invite_availability_keeps_existing_error_types() {
    let _app = app().await;
    let root = grimoire::users::lookup::get_first_root_user()
        .await
        .data
        .unwrap();
    let code = grimoire::users::provision::create_player_pairing_code(UserRole::Member, 1, 8)
        .await
        .data
        .unwrap()
        .code;

    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
    // redeeming a pairing code spends it, whoever it creates
    assert!(
        grimoire::users::provision::redeem_invite(&code, Some("pairing-redeemer"), None)
            .await
            .success
    );
    assert!(
        admin(&root, "invites_revoke", serde_json::json!({ "code": code }))
            .await
            .success
    );
    let used = grimoire::users::provision::check_invite_code(&code).await;
    assert_eq!(used.errors[0].error_type, "invite_exhausted");

    let code = grimoire::users::provision::create_player_pairing_code(UserRole::Member, 1, 8)
        .await
        .data
        .unwrap()
        .code;
    assert!(
        admin(&root, "invites_revoke", serde_json::json!({ "code": code }))
            .await
            .success
    );
    let inactive = grimoire::users::provision::check_invite_code(&code).await;
    assert_eq!(inactive.errors[0].error_type, "invite_inactive");
}

#[cfg(feature = "webauthn")]
#[tokio::test]
async fn passkey_account_link_preserves_target_identity_and_metadata() {
    let _app = app().await;
    let user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "passkey-link-target".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let code = grimoire::users::provision::generate_self_account_link(&user.id)
        .await
        .data
        .unwrap()
        .code;
    let pool = auth_test_pool(_app).await;
    let identity_id: String =
        sqlx::query_scalar("SELECT link_for_user_id FROM invite_codez WHERE code = ?1")
            .bind(&code)
            .fetch_one(&pool)
            .await
            .unwrap();
    let metadata = serde_json::json!({"grimoire_user_id": user.id, "extra": {"keep": true}});
    sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
        .bind(metadata.to_string())
        .bind(&identity_id)
        .execute(&pool)
        .await
        .unwrap();

    let ceremonies = grimoire::users::webauthn_ceremony::open(false)
        .await
        .unwrap();
    let (_, nonce) = ceremonies
        .api()
        .register_start(ALLOWED_ORIGIN, &user.username, Some(&code), None)
        .await
        .expect("start account-link registration");
    let challenge_identity: String =
        sqlx::query_scalar("SELECT identity_id FROM webauthn_challengez WHERE nonce = ?1")
            .bind(&nonce)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(challenge_identity, identity_id);
    let stored_metadata: String =
        sqlx::query_scalar("SELECT metadata FROM identityz WHERE id = ?1")
            .bind(&identity_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&stored_metadata).unwrap(),
        metadata
    );
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
}

#[cfg(feature = "webauthn")]
#[tokio::test]
async fn passkey_account_link_rejects_a_non_account_identity_without_consuming_invite() {
    let _app = app().await;
    let pool = auth_test_pool(_app).await;
    // an identity that holds no instance role is not an account, even with a name.
    let identity_id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO identityz (id, username, created_at) VALUES (?1, ?2, ?3)")
        .bind(&identity_id)
        .bind("passkey-not-an-account")
        .bind(100_i64)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, created_at, is_active, max_uses, use_count) VALUES (?1, ?2, 'account-link', 'member', ?3, ?4, 1, 1, 0)")
        .bind(uuid::Uuid::new_v4().to_string())
        .bind("non-account-link")
        .bind(&identity_id)
        .bind(100_i64)
        .execute(&pool)
        .await
        .unwrap();

    let result = grimoire::users::webauthn_ceremony::open(false)
        .await
        .unwrap()
        .api()
        .register_start(
            ALLOWED_ORIGIN,
            "passkey-not-an-account",
            Some("non-account-link"),
            None,
        )
        .await;
    assert!(matches!(
        result,
        Err(grimoire::users::webauthn_ceremony::CeremonyError::BadRequest(_))
    ));
    let use_count: i64 = sqlx::query_scalar("SELECT use_count FROM invite_codez WHERE code = ?1")
        .bind("non-account-link")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(use_count, 0);
    let identities: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identityz WHERE username = ?1")
        .bind("passkey-not-an-account")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(identities, 1);
}

#[cfg(feature = "webauthn")]
#[tokio::test]
async fn passkey_registration_is_closed_without_an_invite_code() {
    let _app = app().await;
    let result = grimoire::users::webauthn_ceremony::open(false)
        .await
        .unwrap()
        .api()
        .register_start(ALLOWED_ORIGIN, "uninvited-newcomer", None, None)
        .await;
    assert!(matches!(
        result,
        Err(grimoire::users::webauthn_ceremony::CeremonyError::BadRequest(_))
    ));
    let pool = auth_test_pool(_app).await;
    let created: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM identityz WHERE username = 'uninvited-newcomer'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(created, 0);
}

#[tokio::test]
async fn passkey_management_keeps_mutations_scoped_to_owner() {
    let _app = app().await;
    let owner = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "passkey-owner".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let other = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "passkey-other".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let code = grimoire::users::provision::generate_self_account_link(&owner.id)
        .await
        .data
        .unwrap()
        .code;
    let pool = auth_test_pool(_app).await;
    let identity_id: String =
        sqlx::query_scalar("SELECT link_for_user_id FROM invite_codez WHERE code = ?1")
            .bind(code)
            .fetch_one(&pool)
            .await
            .unwrap();
    let credential_row_id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO credentialz (id, identity_id, credential_id, credential_data, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(&credential_row_id)
        .bind(identity_id)
        .bind(credential_row_id.as_bytes())
        .bind("{}")
        .bind("original")
        .bind(100_i64)
        .execute(&pool)
        .await
        .unwrap();

    use grimoire::offal::auth::webauthn_p2p::{delete_passkey, list_passkeys, update_passkey_name};
    let as_user = |user: &grimoire::users::User| {
        grimoire::offal::Caller::new(user.id.clone(), user.username.clone(), user.role)
    };
    let (owner_caller, other_caller) = (as_user(&owner), as_user(&other));
    let rename =
        |name: &str| serde_json::json!({ "credential_id": credential_row_id, "name": name });
    let delete = serde_json::json!({ "credential_id": credential_row_id });
    let names = |caller: grimoire::offal::Caller| async move {
        let listed = list_passkeys(&caller, serde_json::Value::Null).await;
        listed.data.unwrap().as_array().unwrap().to_vec()
    };

    // another account's rename and delete succeed without touching the row
    assert!(
        update_passkey_name(&other_caller, rename("wrong"))
            .await
            .success
    );
    assert!(delete_passkey(&other_caller, delete.clone()).await.success);
    assert_eq!(names(owner_caller.clone()).await[0]["name"], "original");

    assert!(
        update_passkey_name(&owner_caller, rename("renamed"))
            .await
            .success
    );
    assert_eq!(names(owner_caller.clone()).await[0]["name"], "renamed");

    assert!(delete_passkey(&owner_caller, delete).await.success);
    assert!(names(owner_caller).await.is_empty());
}

#[cfg(feature = "webauthn")]
#[tokio::test]
async fn targeted_passkey_login_rejects_deleted_app_accounts_on_both_transports() {
    let app = app().await;
    let user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "passkey-deleted-account".to_string(),
        role: Some(UserRole::Member),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let code = grimoire::users::provision::generate_self_account_link(&user.id)
        .await
        .data
        .unwrap()
        .code;
    let pool = auth_test_pool(app).await;
    let identity_id: String =
        sqlx::query_scalar("SELECT link_for_user_id FROM invite_codez WHERE code = ?1")
            .bind(code)
            .fetch_one(&pool)
            .await
            .unwrap();
    let metadata = serde_json::json!({"grimoire_user_id": user.id, "extra": true}).to_string();
    sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
        .bind(&metadata)
        .bind(&identity_id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(delete_self(&pool, &user).await);

    let request = Request::builder()
        .method("POST")
        .uri("/api/auth/webauthn/login/start")
        .header(header::ORIGIN, ALLOWED_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "username": user.username }).to_string(),
        ))
        .unwrap();
    let response = app.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["error"], "passkey authentication failed");

    let caller = grimoire::offal::Caller::new("guest", "guest", UserRole::Viewer);
    let result = grimoire::offal::auth::webauthn_p2p::login_start(
        &caller,
        serde_json::json!({"username": user.username, "origin": ALLOWED_ORIGIN}),
    )
    .await;
    assert!(!result.success);
    assert_eq!(result.message, "passkey authentication failed");
    let after: String = sqlx::query_scalar("SELECT metadata FROM identityz WHERE id = ?1")
        .bind(identity_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(after, metadata);
}

#[tokio::test]
async fn federation_sync_does_not_link_accounts_by_name() {
    let _app = app().await;
    let root = grimoire::users::lookup::get_first_root_user()
        .await
        .data
        .unwrap();
    let admin = grimoire::users::lookup::get_user_by_username("test-admin")
        .await
        .data
        .unwrap();
    for (user, external_id) in [(&root, "external-root"), (&admin, "external-admin")] {
        let result = grimoire::federation::accounts::sync_federated_user(
            &user.username,
            external_id,
            UserRole::Viewer,
            None,
        )
        .await;
        assert!(!result.success, "linked an account by username");
        let unchanged = grimoire::users::lookup::get_user(&user.id)
            .await
            .data
            .unwrap();
        assert_eq!(unchanged.haruspex_user_id, user.haruspex_user_id);
        assert_eq!(unchanged.role, user.role);
    }

    let created = grimoire::federation::accounts::sync_federated_user(
        "federation-test-user",
        "external-user",
        UserRole::Viewer,
        None,
    )
    .await
    .data
    .expect("create a separate federated user");
    let updated = grimoire::federation::accounts::sync_federated_user(
        "federation-test-user",
        "external-user",
        UserRole::Member,
        None,
    )
    .await
    .data
    .expect("update the existing federated user");
    assert_eq!(updated.id, created.id);
    assert_eq!(updated.role, UserRole::Viewer);
}

#[tokio::test]
async fn http_invite_rejects_claimed_peer_without_consuming_the_code() {
    let app = app().await;
    let user = grimoire::users::lookup::get_user_by_username("test-member")
        .await
        .data
        .expect("member exists");
    let code = grimoire::users::provision::generate_self_account_link(&user.id)
        .await
        .data
        .expect("create account-link code")
        .code;
    let node_id = "a".repeat(64);

    for (header_node, body_node) in [(true, false), (false, true)] {
        let body = serde_json::json!({
            "invite_code": &code,
            "node_id": body_node.then_some(&node_id),
        });
        let mut builder = Request::builder()
            .method("POST")
            .uri("/api/auth/invite")
            .header(header::ORIGIN, ALLOWED_ORIGIN)
            .header(header::CONTENT_TYPE, "application/json");
        if header_node {
            builder = builder.header("X-Peer-Node-Id", &node_id);
        }
        let response = app
            .router
            .clone()
            .oneshot(builder.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(
            grimoire::users::provision::check_invite_code(&code)
                .await
                .success
        );
        assert!(grimoire::users::lookup::get_user_by_node_id(&node_id)
            .await
            .data
            .is_none());
    }

    let request = Request::builder()
        .method("POST")
        .uri("/api/auth/invite")
        .header("X-Peer-Node-Id", &node_id)
        .header(header::ORIGIN, "http://evil.example.com")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "invite_code": code }).to_string(),
        ))
        .unwrap();
    let response = app.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(json["error"].as_str().unwrap().contains("not allowed"));
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );

    let request = Request::builder()
        .method("POST")
        .uri("/api/auth/invite")
        .header(header::ORIGIN, ALLOWED_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "invite_code": code }).to_string(),
        ))
        .unwrap();
    let response = app.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["message"], "logged in via account-link code");
    assert_eq!(json["user"]["id"], user.id);
    assert_eq!(json["user"]["username"], user.username);
    assert_eq!(json["user"]["role"], user.role.to_string());
    assert!(
        !grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
}

#[tokio::test]
async fn p2p_account_link_invite_keeps_code_on_device_conflict() {
    let _app = app().await;
    let target = grimoire::users::lookup::get_user_by_username("test-viewer")
        .await
        .data
        .unwrap();
    let other = grimoire::users::lookup::get_user_by_username("test-member")
        .await
        .data
        .unwrap();
    let occupied = "b".repeat(64);
    let available = "c".repeat(64);
    let occupied_result = grimoire::users::devices::add_peer_node(&other.id, &occupied, None).await;
    assert!(occupied_result.success, "{:?}", occupied_result.errors);
    let code = grimoire::users::provision::generate_self_account_link(&target.id)
        .await
        .data
        .expect("create account-link code")
        .code;
    let caller = grimoire::offal::Caller::new("guest", "guest", UserRole::Viewer);
    let request = |node_id: &str| serde_json::json!({ "invite_code": &code, "node_id": node_id });

    let result = grimoire::offal::auth::users::redeem_invite(&caller, request(&occupied)).await;
    assert!(!result.success);
    assert!(result
        .errors
        .iter()
        .any(|error| error.error_type == "account_link_conflict"));
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&occupied)
            .await
            .data
            .unwrap()
            .id,
        other.id
    );

    let result = grimoire::offal::auth::users::redeem_invite(&caller, request(&available)).await;
    assert!(result.success, "{:?}", result.errors);
    let data = result.data.unwrap();
    assert_eq!(data["message"], "logged in via account-link code");
    assert_eq!(data["user"]["id"], target.id);
    assert_eq!(data["user"]["username"], target.username);
    assert_eq!(data["user"]["role"], target.role.to_string());
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&available)
            .await
            .data
            .unwrap()
            .id,
        target.id
    );
    let replay = grimoire::offal::auth::users::redeem_invite(&caller, request(&available)).await;
    assert!(!replay.success);
}

#[tokio::test]
async fn account_link_invite_rejects_deleted_user() {
    let app = app().await;
    let user = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "deleted-invite-user".to_string(),
        role: Some(UserRole::Viewer),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    let code = grimoire::users::provision::generate_self_account_link(&user.id)
        .await
        .data
        .unwrap()
        .code;
    assert!(delete_self(&auth_test_pool(app).await, &user).await);
    let caller = grimoire::offal::Caller::new("guest", "guest", UserRole::Viewer);
    let result = grimoire::offal::auth::users::redeem_invite(
        &caller,
        serde_json::json!({ "invite_code": &code, "node_id": "d".repeat(64) }),
    )
    .await;
    assert!(!result.success);
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );

    let request = Request::builder()
        .method("POST")
        .uri("/api/auth/invite")
        .header(header::ORIGIN, ALLOWED_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "invite_code": &code }).to_string(),
        ))
        .unwrap();
    let response = app.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
}

#[tokio::test]
async fn account_link_invite_registration_checks_target_and_keeps_existing_user() {
    let _app = app().await;
    let target = grimoire::users::lookup::get_user_by_username("test-viewer")
        .await
        .data
        .unwrap();
    let other = grimoire::users::lookup::get_user_by_username("test-member")
        .await
        .data
        .unwrap();
    let code = grimoire::users::provision::generate_self_account_link(&target.id)
        .await
        .data
        .unwrap()
        .code;
    assert!(
        grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );
    let _ = &other;

    let response = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "ignored-for-account-link".to_string(),
        role: Some(UserRole::Admin),
        invite_code: Some(code.clone()),
    })
    .await;
    let linked = response.data.expect("account link should succeed");
    assert_eq!(linked.id, target.id);
    assert_eq!(linked.role, target.role);
    assert!(
        !grimoire::users::provision::check_invite_code(&code)
            .await
            .success
    );

    let another_code = grimoire::users::provision::generate_self_account_link(&target.id)
        .await
        .data
        .unwrap()
        .code;
    assert!(
        grimoire::users::provision::redeem_invite(&another_code, None, None)
            .await
            .success
    );
    assert!(
        !grimoire::users::provision::check_invite_code(&another_code)
            .await
            .success
    );
}

#[tokio::test]
async fn register_start_with_malformed_body_is_not_a_500() {
    let app = app().await;
    let req = Request::builder()
        .method("POST")
        .uri("/api/auth/webauthn/register/start")
        .header(header::ORIGIN, ALLOWED_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::empty())
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    // pin: an empty body fails axum's `Json<RegisterStartRequest>` extraction
    // before the handler ever runs, so this is axum's own rejection (400),
    // not grimoire's structured ApiError JSON shape - not a 500 either way.
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn login_start_for_unknown_username_is_a_structured_not_found_shaped_error() {
    let app = app().await;
    let body = serde_json::json!({ "username": "definitely-not-a-real-user" }).to_string();
    let req = Request::builder()
        .method("POST")
        .uri("/api/auth/webauthn/login/start")
        .header(header::ORIGIN, ALLOWED_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    // pin: the handler deliberately returns the SAME generic message for an
    // unknown username as it would for a known username with no passkeys -
    // it never reveals whether the username exists.
    assert_eq!(json["code"], "bad_request");
    assert_eq!(json["error"], "passkey authentication failed");
}

#[tokio::test]
async fn login_start_with_disallowed_origin_is_a_structured_error() {
    let app = app().await;
    let body = serde_json::json!({ "username": "whoever" }).to_string();
    let req = Request::builder()
        .method("POST")
        .uri("/api/auth/webauthn/login/start")
        .header(header::ORIGIN, "http://evil.example.com")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap();

    let resp = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(json["code"], "bad_request");
    assert!(
        json["error"]
            .as_str()
            .unwrap()
            .contains("not allowed for webauthn"),
        "unexpected error message: {}",
        json["error"]
    );
}

// ============================================================================
// admin_dispatch routing pin
//
// admin_dispatch (grimoire::admin_dispatch::handle) is not exposed over
// HTTP by this server's router at all - it is reached from other
// transports (tauri local commands, the iroh admin ALPN), never from
// server/src/routes.rs. this test pins its direct routing/authorization
// behavior instead of going through the http router.
// ============================================================================

#[tokio::test]
async fn admin_dispatch_routes_known_command_for_admin_caller() {
    let _app = app().await;
    let caller = grimoire::offal::Caller::new(
        "admin-dispatch-test",
        "admin-dispatch-test",
        UserRole::Admin,
    );
    let resp =
        grimoire::admin_dispatch::handle("server_info", serde_json::Value::Null, &caller).await;

    assert!(
        resp.success,
        "server_info should succeed for an admin caller"
    );
    assert!(resp.data.is_some(), "server_info should return data");
}

#[tokio::test]
async fn admin_dispatch_rejects_non_admin_caller() {
    let _app = app().await;
    let caller = grimoire::offal::Caller::new(
        "admin-dispatch-test-2",
        "admin-dispatch-test-2",
        UserRole::Viewer,
    );
    let resp =
        grimoire::admin_dispatch::handle("server_info", serde_json::Value::Null, &caller).await;

    assert!(!resp.success);
    assert_eq!(resp.errors.len(), 1);
    assert_eq!(resp.errors[0].error_type, "forbidden");
}

#[tokio::test]
async fn admin_dispatch_unknown_command_is_not_found_not_a_panic() {
    let _app = app().await;
    let caller = grimoire::offal::Caller::new(
        "admin-dispatch-test-3",
        "admin-dispatch-test-3",
        UserRole::Admin,
    );
    let resp =
        grimoire::admin_dispatch::handle("not_a_real_command", serde_json::Value::Null, &caller)
            .await;

    assert!(!resp.success);
    assert_eq!(resp.errors.len(), 1);
}
