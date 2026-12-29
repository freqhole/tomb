//! a two-peer SQLite authority for the TypeScript invite interoperability test.

use std::{
    io::{self, Write},
    sync::Arc,
};

use axum::{
    extract::{Query, State},
    http::StatusCode,
    routing::post,
    Json, Router,
};
use haruspex::{
    acl::{
        sqlite::SqliteGrantStore, GrantStore, Resource, ResourcePolicy, Role, RoleGrant, Subject,
    },
    identity::{sqlite::SqliteIdentityStore, DeviceNode, Ed25519Signer, Identity, IdentityStore},
    inbox::AppRelay,
    peer::{
        admin::{AdminResource, AdminResourceKind},
        AppRegistration, PeerBridge, PeerCore, PeerOptions, SystemClock,
    },
    social::{MemorySocialStore, SenderProfile},
    sqlite::admin::SqliteAdminAuthority,
    testing::{
        open_in_memory,
        peer::{LoopbackNetwork, SeqIds},
    },
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

const TOKEN: &str = "invite-bridge-test";

struct Events;
impl haruspex::api::knocks::KnockEvents for Events {
    fn created(&self, _: &haruspex::api::knocks::KnockRequest) {}
    fn accepted(&self, _: &haruspex::api::knocks::KnockRequest) {}
}

#[derive(Deserialize)]
struct Auth {
    token: String,
}

async fn call(
    State(bridge): State<Arc<PeerBridge>>,
    Query(auth): Query<Auth>,
    body: String,
) -> Result<Json<Value>, StatusCode> {
    if auth.token != TOKEN {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let request = serde_json::from_str(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok(Json(bridge.handle(request).await))
}

async fn serve(peer: PeerCore) -> io::Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let router = Router::new()
        .route("/call", post(call))
        .with_state(Arc::new(PeerBridge::new(peer)));
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            eprintln!("invite test bridge stopped: {error}");
        }
    });
    Ok(format!("http://{addr}"))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pool = open_in_memory().await;
    let identities = SqliteIdentityStore::new(pool.clone());
    let network = LoopbackNetwork::default();
    let clock = Arc::new(SystemClock::new());
    let authority = Arc::new(SqliteAdminAuthority::new(
        pool.clone(),
        ["wall", "other"]
            .into_iter()
            .map(|id| AdminResource {
                kind: AdminResourceKind::App,
                id: id.into(),
            })
            .collect(),
        clock.clone(),
        Arc::new(Events),
        None,
        Vec::new(),
    ));
    for app in ["wall", "other"] {
        authority
            .admission()
            .set_policy(&Resource::app(app), &ResourcePolicy::default())
            .await?;
    }
    let mut peers = Vec::new();
    let mut keys = Vec::new();
    for (name, seed, grant) in [
        ("nancy", 1, Some(("wall", Role::Admin))),
        ("sluggo", 2, None),
        ("fritzi", 3, Some(("wall", Role::Member))),
        ("agnes", 4, Some(("other", Role::Admin))),
    ] {
        let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
        let key = signer.key().clone();
        let id = Uuid::new_v4();
        identities
            .upsert_identity(Identity {
                id,
                username: Some(name.into()),
                created_at: 1,
                metadata: None,
                deleted_at: None,
            })
            .await?;
        identities
            .add_device(DeviceNode {
                identity_id: id,
                node_id: key.canonical_text()?,
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await?;
        if let Some((app, role)) = grant {
            SqliteGrantStore::new(pool.clone())
                .grant(RoleGrant {
                    subject: Subject::Identity { identity_id: id },
                    resource: Resource::app(app),
                    role,
                    granted_by: "fixture".into(),
                    granted_at: 1,
                    expires_at: None,
                    removed_at: None,
                })
                .await?;
        }
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key.clone())?),
            Arc::new(network.transport_for(key.clone())),
            signer,
            clock.clone(),
            Arc::new(SeqIds::new(name)),
        );
        if grant.is_some() {
            authority.bind(&mut options);
        }
        let peer = PeerCore::open(options)?;
        if name == "nancy" {
            let mut app = AppRegistration::new("wall", "the wall");
            app.relay = Some(AppRelay::new(
                Ed25519Signer::from_seed(&[4; 32]).key().clone(),
            ));
            peer.apps().register(app).await?;
        }
        keys.push(key);
        peers.push(serve(peer).await?);
    }
    println!(
        "{}",
        json!({
            "nancy": peers[0], "sluggo": peers[1], "authority": keys[0], "token": TOKEN,
            "recipient": keys[1], "member": peers[2], "otherAdmin": peers[3], "relay": keys[3],
        })
    );
    io::stdout().flush()?;
    std::future::pending::<()>().await;
    Ok(())
}
