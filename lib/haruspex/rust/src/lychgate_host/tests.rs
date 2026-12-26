use super::*;
use axum::{body::Body, http::Request};
use tower::ServiceExt;
use tower_sessions::MemoryStore;

use crate::{
    challenge::sqlite::SqliteChallengeStore, registration::sqlite::SqliteRegistrationStore, testing,
};

async fn app() -> Router {
    let pool = testing::open_in_memory().await;
    let stores = LychgateHostStores::new(
        testing::identity_store(&pool),
        testing::credential_store(&pool),
        SqliteChallengeStore::new(pool.clone()),
        testing::invite_store(&pool),
        SqliteRegistrationStore::new(pool.clone()),
        testing::group_store(&pool),
        async |identities, username| identities.find_by_username(&username).await,
    );
    let mut config = LychgateHostConfig::new(
        vec![
            HeaderValue::from_static("localhost:4177"),
            HeaderValue::from_static("127.0.0.1:4177"),
        ],
        "http://localhost:4176".parse().unwrap(),
        "localhost",
        "haruspex",
        "haruspex.example.4177",
    )
    .unwrap();
    config
        .allowed_origins
        .push(HeaderValue::from_static("http://127.0.0.1:4176"));
    config.session_cookie_secure = false;
    router((stores, MemoryStore::default()), config)
}

#[tokio::test]
async fn anonymous_account_and_group_reads_are_denied() {
    let app = app().await;
    for path in [
        "/api/whoami",
        "/api/groups",
        "/api/groups/00000000-0000-4000-8000-000000000000/members",
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, "localhost:4177")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn wrong_origin_and_rebound_host_cannot_start_registration() {
    let app = app().await;
    for (host, origin) in [
        ("localhost:4177", "https://untrusted.example"),
        ("untrusted.example", "http://localhost:4176"),
        ("127.0.0.1:4177", "http://127.0.0.1:4176"),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::post("/api/register/start")
                    .header(header::HOST, host)
                    .header(header::ORIGIN, origin)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"username":"alice"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{host} {origin}");
    }
}

#[tokio::test]
async fn http_origin_allowlist_and_cors_accept_both_loopback_hosts() {
    let app = app().await;
    for (host, origin, allowed) in [
        ("localhost:4177", "http://localhost:4176", true),
        ("127.0.0.1:4177", "http://127.0.0.1:4176", true),
        ("localhost:4177", "https://untrusted.example", false),
    ] {
        let request = |method| {
            Request::builder()
                .method(method)
                .uri("/api/logout")
                .header(header::HOST, host)
                .header(header::ORIGIN, origin)
        };
        let preflight = app
            .clone()
            .oneshot(
                request(Method::OPTIONS)
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let response = app
            .clone()
            .oneshot(request(Method::POST).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(preflight.status().is_success());
        assert_eq!(
            response.status(),
            if allowed {
                StatusCode::OK
            } else {
                StatusCode::FORBIDDEN
            }
        );
        for headers in [preflight.headers(), response.headers()] {
            assert_eq!(
                headers
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|value| value.to_str().ok()),
                allowed.then_some(origin),
            );
        }
    }
}

#[tokio::test]
async fn host_router_composes_without_guarding_app_routes() {
    let response = Router::new()
        .route("/health", get(|| async { StatusCode::NO_CONTENT }))
        .merge(app().await)
        .oneshot(Request::get("/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}
