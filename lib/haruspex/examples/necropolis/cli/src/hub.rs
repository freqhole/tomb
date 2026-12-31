//! necropolis as a relay hub: the relay app for one app id, in its own process apart from any
//! app host (relay app spec §2, §4). it holds items only for members of its app; anyone with
//! its invite code joins, and joining makes it their relay hub for that app.

use std::path::{Path, PathBuf};

use haruspex::{
    acl::Role,
    identity::PeerKey,
    peer::{
        admin::AdminInviteOptions,
        bootstrap::{
            open_bootstrap, Bootstrap, BootstrapOptions, BootstrapSettings, BootstrapState,
            CreateIdentityInput,
        },
        DeviceApp, PeerRelayOptions, TransportStatus,
    },
    social::Reachability,
};
use serde_json::json;
use tokio::time::{sleep, timeout, Duration};

use crate::{app_authority::AppAuthority, Error, APP_ID};

/// the app id a hub relays for when `--app` is not given.
pub(crate) const DEFAULT_APP: &str = "necropolis-hub";

pub(crate) struct Hub {
    pub bootstrap: Bootstrap,
    pub ready: serde_json::Value,
}

pub(crate) async fn run(args: &[String]) -> Result<(), Error> {
    let flag = |name: &str| {
        let at = args.iter().position(|arg| arg == name)?;
        args.get(at + 1).cloned()
    };
    let app = flag("--app").unwrap_or_else(|| DEFAULT_APP.to_owned());
    let data = flag("--data").map_or_else(
        || {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../.data/hubs")
                .join(&app)
        },
        PathBuf::from,
    );
    let owners = flag("--owner")
        .map(|keys| {
            keys.split(',')
                .filter(|key| !key.trim().is_empty())
                .map(|key| PeerKey::parse(key.trim()))
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()
        .map_err(|_| "--owner needs comma separated peer keys")?
        .unwrap_or_default();
    let hub = open(&data, &app, &owners).await?;
    println!("{}", hub.ready);
    tokio::signal::ctrl_c().await?;
    hub.bootstrap.shutdown().await?;
    Ok(())
}

/// opens (or reopens) the hub under `data`: its peer, its app authority and held items, with
/// itself as the app's root and each owner as an admin.
pub(crate) async fn open(data: &Path, app: &str, owners: &[PeerKey]) -> Result<Hub, Error> {
    let mut options = BootstrapOptions::new(data.join("peer"));
    options.app = Some(DeviceApp::new(APP_ID, None));
    let authority = AppAuthority::prepare(&mut options, &data.join("authority"), app).await?;
    let mut relay = PeerRelayOptions::new(authority.relay_store());
    relay.hosted_apps = Some(vec![app.to_owned()]);
    options.relay = Some(relay);
    let bootstrap = open_bootstrap(options).await?;
    if matches!(bootstrap.state(), BootstrapState::Empty) {
        let mut profile = CreateIdentityInput::new(format!("relay hub {app}"));
        let mut settings = BootstrapSettings::default();
        settings.reachability = Some(Reachability::Open);
        profile.settings = Some(settings);
        bootstrap.create_identity(profile).await?;
    }
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        return Err("the relay hub peer is not ready".into());
    };
    let snapshot = timeout(Duration::from_secs(15), async {
        loop {
            let snapshot = peer.snapshot().await?;
            match snapshot.connection {
                TransportStatus::Online => return Ok::<_, Error>(snapshot),
                TransportStatus::Offline => return Err("iroh endpoint failed to start".into()),
                _ => {}
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| "the relay hub did not come online")??;
    let key = snapshot.social.local_peer.clone();
    authority
        .seed(&key, Some(&snapshot.device_key), Role::Root)
        .await?;
    for owner in owners {
        authority.seed(owner, None, Role::Admin).await?;
    }
    // one code for everyone this run; joining the app is what makes this their relay hub.
    let codes = peer
        .admin(authority.admin_resource())
        .await?
        .generate_invites(
            AdminInviteOptions {
                role: Role::Member,
                count: Some(1),
                word_count: None,
                expires_hours: Some(24),
                uses: Some(0),
                recipient: None,
            },
            None,
        )
        .await?;
    let invite = codes.first().ok_or("the relay hub made no invite")?;
    let ready = json!({
        "relayHub": app,
        "link": key.canonical_text()?,
        "node": snapshot.device_key.canonical_text()?,
        "invite": invite,
        "data": data,
    });
    Ok(Hub { bootstrap, ready })
}
