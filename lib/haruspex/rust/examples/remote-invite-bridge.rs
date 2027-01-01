//! a SQLite authority for the TypeScript invite and cross-runtime smoke tests.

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
    identity::{
        sqlite::SqliteIdentityStore, DeviceNode, Ed25519Signer, Identity, IdentityStore, PeerKey,
    },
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
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;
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

async fn authority(
    pool: &SqlitePool,
    apps: &[&str],
    clock: Arc<SystemClock>,
) -> Result<Arc<SqliteAdminAuthority>, Box<dyn std::error::Error>> {
    let authority = Arc::new(SqliteAdminAuthority::new(
        pool.clone(),
        apps.iter()
            .map(|&id| AdminResource {
                kind: AdminResourceKind::App,
                id: id.into(),
            })
            .collect(),
        clock,
        Arc::new(Events),
        None,
        Vec::new(),
    ));
    for &app in apps {
        authority
            .admission()
            .set_policy(&Resource::app(app), &ResourcePolicy::default())
            .await?;
    }
    Ok(authority)
}

async fn register_identity(
    pool: &SqlitePool,
    key: &PeerKey,
    name: &str,
    grant: Option<(&str, Role)>,
) -> Result<(), Box<dyn std::error::Error>> {
    let identities = SqliteIdentityStore::new(pool.clone());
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
    Ok(())
}

fn announce(endpoints: impl Serialize) -> Result<(), Box<dyn std::error::Error>> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &endpoints)?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(())
}

#[cfg(feature = "seal")]
async fn serve_smoke(
    options: haruspex::peer::bootstrap::BootstrapOptions,
    token: &str,
    prepare: impl AsyncFnOnce(
        &haruspex::peer::bootstrap::Bootstrap,
    ) -> Result<(), Box<dyn std::error::Error>>,
) -> Result<String, Box<dyn std::error::Error>> {
    use haruspex::{
        peer::{bootstrap::open_bootstrap, changed_event},
        testing::serve_bridge,
    };
    let mut options = options;
    let (events, _) = tokio::sync::broadcast::channel(128);
    let changed = events.clone();
    options.on_change = Some(Arc::new(move || {
        let _ = changed.send(changed_event());
    }));
    let bootstrap = open_bootstrap(options).await?;
    prepare(&bootstrap).await?;
    let address = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await?
        .local_addr()?;
    let bridge = Arc::new(PeerBridge::from_bootstrap(bootstrap));
    let token = token.to_owned();
    tokio::spawn(async move {
        if let Err(error) = serve_bridge(bridge, events, address, token).await {
            eprintln!("smoke test bridge stopped: {error}");
        }
    });
    Ok(format!("http://{address}"))
}

#[cfg(feature = "seal")]
#[derive(Clone, Debug, Default)]
struct LocalDiscovery(iroh::address_lookup::MemoryLookup);

#[cfg(feature = "seal")]
impl iroh::address_lookup::AddressLookupBuilder for LocalDiscovery {
    fn into_address_lookup(
        self,
        endpoint: &iroh::Endpoint,
    ) -> Result<
        impl iroh::address_lookup::AddressLookup,
        iroh::address_lookup::AddressLookupBuilderError,
    > {
        use iroh::Watcher;

        let lookup = self.0.clone();
        let mut addresses = endpoint.watch_addr();
        lookup.set_endpoint_info(addresses.get());
        tokio::spawn(endpoint.closed().run_until(async move {
            while let Ok(address) = addresses.updated().await {
                lookup.set_endpoint_info(address);
            }
        }));
        Ok(self.0)
    }
}

#[cfg(feature = "seal")]
async fn cross_runtime(data_dir: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    use haruspex::{
        peer::bootstrap::{BootstrapOptions, BootstrapState, CreateIdentityInput},
        sqlite::{open_at, DEFAULT_DB_FILENAME},
    };
    use iroh::address_lookup::{PkarrPublisher, PkarrResolver};

    let pool = open_at(&data_dir.join(DEFAULT_DB_FILENAME)).await?;
    let authority = authority(&pool, &["wall", "other"], Arc::new(SystemClock::new())).await?;
    let token = Uuid::new_v4().to_string();
    let local = LocalDiscovery::default();
    // the harness's loopback iroh relay: with it, the Rust peers home there and skip n0 discovery, and every
    // dial carries that relay as its hint (browser peers home there too). without it, public n0 is used.
    let relay: Option<iroh::RelayUrl> = std::env::var("SMOKE_IROH_RELAY")
        .ok()
        .map(|url| url.parse())
        .transpose()?;
    let options = |dir: &std::path::Path| {
        let mut options = BootstrapOptions::new(dir);
        let local = local.clone();
        let public = relay.is_none();
        options.relays = relay.clone().map(|url| vec![url]);
        // the two Rust endpoints share discovery.
        options.discovery = Some(Arc::new(move |builder| {
            let builder = builder.address_lookup(local.clone());
            if public {
                builder
                    .address_lookup(PkarrPublisher::n0_dns())
                    .address_lookup(PkarrResolver::n0_dns())
            } else {
                builder
            }
        }));
        options
    };
    let mut host_options = options(data_dir);
    host_options.admin_authority = Some(authority);
    let nancy = serve_smoke(host_options, &token, async |bootstrap| {
        bootstrap
            .create_identity(CreateIdentityInput::new("nancy"))
            .await?;
        let BootstrapState::Ready { peer } = bootstrap.state() else {
            return Err(io::Error::other("rust peer did not initialize").into());
        };
        peer.apps()
            .register(AppRegistration::new("wall", "the wall"))
            .await?;
        let key = peer.snapshot().await?.social.local_peer;
        register_identity(&pool, &key, "nancy", Some(("wall", Role::Admin))).await
    })
    .await?;
    let linked = serve_smoke(options(&data_dir.join("linked")), &token, async |_| Ok(())).await?;
    announce(json!({ "nancy": nancy, "linked": linked, "token": token }))?;
    std::future::pending::<()>().await;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // diagnostics only: RUST_LOG turns on tracing to stderr, which the smoke harness inherits.
    if std::env::var_os("RUST_LOG").is_some() {
        tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .with_writer(io::stderr)
            .init();
    }
    if std::env::args().nth(1).is_some() {
        #[cfg(feature = "seal")]
        {
            let args: Vec<_> = std::env::args().collect();
            if let [_, mode, data] = args.as_slice() {
                if mode == "--cross-runtime" {
                    return cross_runtime(std::path::Path::new(data)).await;
                }
            }
        }
        return Err(io::Error::other("expected --cross-runtime <data> with seal").into());
    }
    let pool = open_in_memory().await;
    let network = LoopbackNetwork::default();
    let clock = Arc::new(SystemClock::new());
    let authority = authority(&pool, &["wall", "other"], clock.clone()).await?;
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
        register_identity(&pool, &key, name, grant).await?;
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
    announce(json!({
            "nancy": peers[0], "sluggo": peers[1], "authority": keys[0], "token": TOKEN,
            "recipient": keys[1], "member": peers[2], "otherAdmin": peers[3], "relay": keys[3],
    }))?;
    std::future::pending::<()>().await;
    Ok(())
}
