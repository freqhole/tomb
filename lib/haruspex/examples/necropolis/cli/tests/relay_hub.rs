//! live (RELAY-APP-10): necropolis runs as a relay hub in its own process, apart from the app
//! host, and holds (1) a sealed message for a friend who is away and (2) a join request for an
//! app host who is away, which the host decides once it is back. real iroh with the defaults the
//! necropolis cast uses (n0 iroh relays and discovery, plus local mdns).

#[allow(dead_code)]
#[path = "../src/app_authority.rs"]
mod app_authority;

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use app_authority::AppAuthority;
use haruspex::{
    acl::Role,
    friend::FriendStatus,
    identity::PeerKey,
    knock::{sqlite::SqliteKnockStore, KnockScope},
    peer::{
        admin::AdminRequestDecision,
        bootstrap::{
            open_bootstrap, Bootstrap, BootstrapOptions, BootstrapSettings, BootstrapState,
            CreateIdentityInput,
        },
        AppRegistration, DeviceApp, InviteInput, InviteResult, PeerCore, PeerRelayOptions,
        PeerSnapshot, ProfilePatch, SealedState, TransportStatus,
    },
    relay::MemoryRelayStore,
    social::{
        OrderedPage, ProfileAudience, ProfileDisclosureRule, ProfileField, ProfilePolicy,
        Reachability, RequestId,
    },
};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::{sleep, timeout},
};

type Error = Box<dyn std::error::Error + Send + Sync>;

const HUB_APP: &str = "necropolis-hub";
const CLUB: &str = "rollo-club";
const MEMBER_APP: &str = "net.freqhole.necropolis-cli";

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../.data/relay-run-{nanos}"));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            eprintln!("could not remove test data: {error}");
        }
    }
}

struct HubProcess {
    _child: Child,
    key: PeerKey,
    invite: String,
}

/// starts `necropolis relay-hub` as its own process and reads its readiness line.
async fn spawn_hub(data: &Path) -> Result<HubProcess, Error> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_necropolis"))
        .args(["relay-hub", "--app", HUB_APP, "--data"])
        .arg(data)
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let stdout = child.stdout.take().ok_or("relay hub stdout")?;
    let mut lines = BufReader::new(stdout).lines();
    let line = timeout(Duration::from_secs(60), lines.next_line())
        .await
        .map_err(|_| "the relay hub did not start")??
        .ok_or("the relay hub exited")?;
    let ready: Value = serde_json::from_str(&line)?;
    assert_eq!(ready["relayHub"], HUB_APP);
    // keep draining stdout so the hub never blocks on a full pipe.
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    Ok(HubProcess {
        _child: child,
        key: PeerKey::parse(ready["link"].as_str().ok_or("hub link")?)?,
        invite: ready["invite"].as_str().ok_or("hub invite")?.to_owned(),
    })
}

/// a person's device that can go away (shut down) and come back from the same data.
struct Member {
    name: &'static str,
    dir: PathBuf,
    hosts_club: bool,
    bootstrap: Option<Bootstrap>,
    peer: Option<Arc<PeerCore>>,
}

impl Member {
    fn new(root: &Path, name: &'static str, hosts_club: bool) -> Self {
        Self {
            name,
            dir: root.join(name),
            hosts_club,
            bootstrap: None,
            peer: None,
        }
    }

    fn peer(&self) -> Arc<PeerCore> {
        self.peer.clone().expect("member is online")
    }

    async fn open(&mut self) -> Result<PeerSnapshot, Error> {
        let mut options = BootstrapOptions::new(self.dir.join("peer"));
        options.app = Some(DeviceApp::new(MEMBER_APP, None));
        // relay use only: a member holds nothing for others.
        options.relay = Some(PeerRelayOptions::new(Arc::new(MemoryRelayStore::default())));
        // friends see that this person uses the hub's app, so senders pick the hub for them.
        options.profile_disclosure = Some(ProfilePolicy {
            disclosure: vec![ProfileDisclosureRule {
                audience: ProfileAudience::Friend,
                fields: vec![ProfileField::Ext(HUB_APP.into())],
            }],
        });
        let club = if self.hosts_club {
            Some(AppAuthority::prepare(&mut options, &self.dir.join("authority"), CLUB).await?)
        } else {
            // an applicant keeps its own knocks.
            let pool = haruspex::sqlite::open(&self.dir.join("knocks")).await?;
            options.knock_store = Some(Arc::new(SqliteKnockStore::new(pool)));
            None
        };
        let bootstrap = open_bootstrap(options).await?;
        if matches!(bootstrap.state(), BootstrapState::Empty) {
            let mut profile = CreateIdentityInput::new(self.name);
            let mut settings = BootstrapSettings::default();
            settings.reachability = Some(Reachability::Open);
            profile.settings = Some(settings);
            bootstrap.create_identity(profile).await?;
        }
        let BootstrapState::Ready { peer } = bootstrap.state() else {
            return Err(format!("{} is not ready", self.name).into());
        };
        let snapshot = eventually(15, "came online", async || {
            let snapshot = peer.snapshot().await?;
            Ok(matches!(snapshot.connection, TransportStatus::Online).then_some(snapshot))
        })
        .await?;
        if let Some(club) = club {
            club.seed(
                &snapshot.social.local_peer,
                Some(&snapshot.device_key),
                Role::Root,
            )
            .await?;
        }
        self.bootstrap = Some(bootstrap);
        self.peer = Some(peer);
        Ok(snapshot)
    }

    async fn close(&mut self) -> Result<(), Error> {
        self.peer = None;
        if let Some(bootstrap) = self.bootstrap.take() {
            bootstrap.shutdown().await?;
        }
        Ok(())
    }
}

async fn eventually<T>(
    seconds: u64,
    what: &str,
    mut check: impl AsyncFnMut() -> Result<Option<T>, Error>,
) -> Result<T, Error> {
    timeout(Duration::from_secs(seconds), async {
        loop {
            if let Some(value) = check().await? {
                return Ok::<_, Error>(value);
            }
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .map_err(|_| format!("timed out waiting: {what}"))?
}

/// joins the hub's app with its invite; joining is what makes the hub this member's relay hub.
async fn join_hub(peer: &PeerCore, hub: &HubProcess) -> Result<(), Error> {
    let mut patch = ProfilePatch::default();
    patch.ext = Some([(HUB_APP.to_owned(), Some(json!({"v": 1})))].into());
    peer.profile_update(patch).await?;
    let joined = peer
        .invites()
        .redeem(InviteInput::new(
            hub.key.clone(),
            HUB_APP.into(),
            hub.invite.clone(),
        ))
        .await?;
    assert!(matches!(joined, InviteResult::Joined { .. }), "{joined:?}");
    eventually(60, "the hub relays for the app", async || {
        Ok(peer
            .apps()
            .list()
            .await?
            .iter()
            .any(|app| {
                app.id == HUB_APP
                    && app
                        .relay
                        .as_ref()
                        .is_some_and(|relay| relay.provides && relay.key == hub.key)
            })
            .then_some(()))
    })
    .await
}

fn transient(error: &str) -> bool {
    error.contains("onflict") || error.contains("database is locked")
}

/// a social write racing the peer's own background writes gets a store conflict; try again.
async fn retry_conflict<T>(mut write: impl AsyncFnMut() -> Result<T, Error>) -> Result<T, Error> {
    let mut tries = 0;
    loop {
        match write().await {
            Err(error) if tries < 10 && transient(&format!("{error:?}")) => {
                tries += 1;
                sleep(Duration::from_millis(100)).await;
            }
            result => return result,
        }
    }
}

async fn befriend(from: &PeerCore, to: &PeerCore) -> Result<(), Error> {
    let from_key = from.snapshot().await?.social.local_peer;
    let to_key = to.snapshot().await?.social.local_peer;
    retry_conflict(async || Ok(from.add_friend(to_key.clone(), None).await?)).await?;
    let request = eventually(90, "the friend request arrived", async || {
        Ok(to
            .snapshot()
            .await?
            .social
            .pending_requests
            .into_iter()
            .find(|request| request.body.from.key == from_key))
    })
    .await?;
    let id = RequestId::new(request.envelope.id)?;
    retry_conflict(async || Ok(to.accept_request(&from_key, &id).await?)).await?;
    eventually(90, "the friendship was accepted", async || {
        Ok(from
            .snapshot()
            .await?
            .social
            .edges
            .iter()
            .any(|edge| {
                edge.peer_key.as_ref() == Some(&to_key) && edge.status == FriendStatus::Accepted
            })
            .then_some(()))
    })
    .await
}

async fn sealed_ready(peer: &PeerCore, friend: &PeerKey) -> Result<(), Error> {
    eventually(60, "sealed chat became ready", async || {
        Ok(peer
            .snapshot()
            .await?
            .chat
            .sealed
            .iter()
            .any(|thread| &thread.peer == friend && thread.state == SealedState::Ready)
            .then_some(()))
    })
    .await
}

async fn received(
    peer: &PeerCore,
    author: &PeerKey,
    text: &str,
    seconds: u64,
) -> Result<(), Error> {
    let thread = retry_conflict(async || Ok(peer.chat().open(author).await?)).await?;
    let found = eventually(seconds, text, async || {
        let page = peer
            .chat()
            .messages(
                &thread,
                OrderedPage::Before {
                    cursor: None,
                    limit: 50,
                },
            )
            .await?;
        Ok(page
            .items
            .iter()
            .any(|message| &message.author == author && message.text == text)
            .then_some(()))
    })
    .await;
    if found.is_err() {
        eprintln!("findings: {:?}", peer.snapshot().await?.findings);
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "live: spawns the relay hub process and uses real iroh"]
async fn relay_hub_holds_for_an_offline_friend_and_an_offline_host() -> Result<(), Error> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .try_init();
    let root = Scratch::new();
    let hub = spawn_hub(&root.0.join("hub")).await?;
    let mut nancy = Member::new(&root.0, "nancy", false);
    let mut sluggo = Member::new(&root.0, "sluggo", false);
    let mut rollo = Member::new(&root.0, "rollo", true);
    let nancy_key = nancy.open().await?.social.local_peer;
    let sluggo_key = sluggo.open().await?.social.local_peer;
    let rollo_key = rollo.open().await?.social.local_peer;
    for member in [&nancy, &sluggo, &rollo] {
        join_hub(&member.peer(), &hub).await?;
        eprintln!("{} joined the relay hub", member.name);
    }
    rollo
        .peer()
        .apps()
        .register(AppRegistration::new(CLUB, CLUB))
        .await?;
    befriend(&nancy.peer(), &sluggo.peer()).await?;
    befriend(&nancy.peer(), &rollo.peer()).await?;
    eprintln!("friends made");

    // 1. a friend who is away gets the message the relay hub held, once back.
    sealed_ready(&nancy.peer(), &sluggo_key).await?;
    sealed_ready(&sluggo.peer(), &nancy_key).await?;
    // nancy picks the relay hub for sluggo once his profile says he uses its app.
    eventually(90, "nancy saw that sluggo uses the hub app", async || {
        Ok(nancy
            .peer()
            .snapshot()
            .await?
            .friend_profile_ext
            .get(&sluggo_key)
            .is_some_and(|ext| ext.contains_key(HUB_APP))
            .then_some(()))
    })
    .await?;
    let thread = retry_conflict(async || Ok(nancy.peer().chat().open(&sluggo_key).await?)).await?;
    let send = async |text: &str| {
        retry_conflict(async || Ok(nancy.peer().chat().send(&thread, text).await?)).await
    };
    send("see you at the gate").await?;
    received(&sluggo.peer(), &nancy_key, "see you at the gate", 60).await?;
    sluggo.close().await?;
    send("held for sluggo").await?;
    eventually(120, "the relay hub held the message", async || {
        let page = nancy
            .peer()
            .chat()
            .messages(
                &thread,
                OrderedPage::Before {
                    cursor: None,
                    limit: 50,
                },
            )
            .await?;
        Ok(page
            .items
            .iter()
            .any(|message| {
                message.text == "held for sluggo"
                    && message.held_by.iter().any(|app| app == HUB_APP)
            })
            .then_some(()))
    })
    .await?;
    eprintln!("the relay hub holds the message");
    sluggo.open().await?;
    received(&sluggo.peer(), &nancy_key, "held for sluggo", 120).await?;
    eprintln!("sluggo got the held message");

    // 2. a host who is away gets the join request the relay hub held, and decides it later.
    // coming back starts the host's sealing key for its relay hub; a profile edit tells friends.
    rollo.close().await?;
    rollo.open().await?;
    let mut checks = 0;
    eventually(180, "nancy learned rollo's relay hub offer", async || {
        let offered = nancy
            .peer()
            .snapshot()
            .await?
            .friend_hosted_apps
            .get(&rollo_key)
            .is_some_and(|apps| {
                apps.iter()
                    .any(|app| app.id == CLUB && app.admission.is_some())
            });
        if !offered {
            if checks % 25 == 0 {
                let mut patch = ProfilePatch::default();
                patch.bio = Some(Some(format!("hosting the club ({checks})")));
                rollo.peer().profile_update(patch).await?;
            }
            checks += 1;
        }
        Ok(offered.then_some(()))
    })
    .await?;
    rollo.close().await?;
    eprintln!("rollo is away");
    let scope = KnockScope::Resource {
        resource_id: CLUB.into(),
        requested_role: None,
    };
    let knocked = nancy
        .peer()
        .access()
        .knock_for_app(CLUB, &rollo_key, scope, "let me in".into())
        .await;
    eprintln!("knock while the host is away: {knocked:?}");
    // the applicant goes away too, so the request can only reach the host through the hub.
    nancy.close().await?;
    rollo.open().await?;
    let host = rollo.peer();
    let admin = host.admin(AppAuthority::admin_resource_for(CLUB)).await?;
    let request = eventually(150, "the host pulled the held request", async || {
        Ok(admin.list_requests(false).await?.pop())
    })
    .await?;
    eprintln!("rollo has the held request: {request:?}");
    admin
        .decide_request(
            &request.id,
            AdminRequestDecision::Accept {
                role: Role::Member,
                expires_at: None,
            },
            None,
        )
        .await?;
    nancy.open().await?;
    eventually(150, "nancy joined the club", async || {
        Ok(nancy
            .peer()
            .joined_apps()
            .await?
            .iter()
            .any(|app| app.app == CLUB)
            .then_some(()))
    })
    .await?;
    eprintln!("nancy joined the club");
    drop(admin);
    drop(host);

    for member in [&mut nancy, &mut sluggo, &mut rollo] {
        member.close().await?;
    }
    Ok(())
}
