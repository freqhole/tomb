use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, RwLock},
    time::Duration,
};

use haruspex::{
    acl::Role,
    devices::link::{link_code, ExistingDevicePhase},
    identity::PeerKey,
    peer::{
        bootstrap::{
            open_bootstrap, BootstrapOptions, BootstrapSettings, BootstrapState,
            CreateIdentityInput,
        },
        AppData, AppRegistration, AppSend, Clock, DeviceApp, InviteInput, InviteResult, PeerCore,
        PeerRelayOptions, PeerSnapshot, ProfilePatch, RandomIds, SystemClock, TransportStatus,
    },
    relay::MemoryRelayStore,
    social::{default_profile_policy, ProfileAudience, ProfileField, Reachability, UnixMillis},
    sqlite::{self, admin::SqliteAdminAuthority},
    testing::{
        peer::{
            host_access_command, load_persona, parse_duration, start_persona, ActionFuture,
            AppAction, HostAction, HostControls, PersonaCastMember, PersonaCommandHandle,
            PersonaDirector, PersonaEngine, PersonaOptions, PersonaRoster,
        },
        world::persona::{CastPersona, CastPersonaCommandScope},
    },
};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::{sleep, timeout},
};

use crate::{
    wall::{actions, WallHost, APP},
    Error,
};

#[cfg(test)]
#[path = "cast_tests.rs"]
mod tests;

const WORLD: &str = include_str!("../../../../rust/fixtures/world/world.json");

#[derive(Clone)]
pub(crate) struct ActionContext {
    pub(crate) member: String,
    pub(crate) peer: Arc<PeerCore>,
}

pub(crate) type AppActionHandler =
    Arc<dyn Fn(ActionContext, BTreeMap<String, String>) -> ActionFuture + Send + Sync>;
pub(crate) type AppActions = BTreeMap<String, BTreeMap<String, AppActionHandler>>;

pub(crate) fn register_cast_actions(actions: &mut AppActions, authority: PeerKey) {
    let paint = Arc::new(move |context: ActionContext, args| {
        let authority = authority.clone();
        Box::pin(async move {
            let (tx, mut rx) = mpsc::channel::<AppData>(16);
            let from = authority.clone();
            let _subscription = context
                .peer
                .for_app(APP)
                .subscribe(Arc::new(move |data| {
                    if data.from == from && tx.try_send(data.clone()).is_err() {
                        tracing::warn!("cast wall response queue is full or closed");
                    }
                }))
                .map_err(|error| error.to_string())?
                .on_drop();
            let request = |op: &str| format!("{}-{op}", uuid::Uuid::new_v4());
            let view = json!({ "op": "view", "id": request("view") });
            let response = cast_wall_request(&context.peer, &authority, &mut rx, view).await?;
            let generation = response["board"]["generation"]
                .as_u64()
                .ok_or("wall snapshot missing generation")?;
            let (x, y, color) = actions::paint(&context.member, &args)?;
            let op = json!({
                "op": "paint", "id": request("paint"), "generation": generation,
                "cells": [{ "x": x, "y": y, "color": color }],
            });
            cast_wall_request(&context.peer, &authority, &mut rx, op).await?;
            Ok(())
        }) as ActionFuture
    });
    actions
        .entry(APP.to_owned())
        .or_default()
        .insert("paint".to_owned(), paint);
}

async fn cast_wall_request(
    peer: &PeerCore,
    authority: &PeerKey,
    rx: &mut mpsc::Receiver<AppData>,
    body: Value,
) -> Result<Value, String> {
    let id = body["id"]
        .as_str()
        .ok_or("wall request has no id")?
        .to_owned();
    let sent = peer.for_app(APP).send(authority, body).await;
    if sent != AppSend::Delivered {
        return Err(format!("wall request was not delivered: {sent:?}"));
    }
    timeout(Duration::from_secs(20), async {
        while let Some(data) = rx.recv().await {
            if let Some(result) = data.body["results"]
                .as_array()
                .and_then(|results| results.iter().find(|result| result["id"] == id))
            {
                if let Some(error) = result["error"].as_str() {
                    return Err(error.to_owned());
                }
                return Ok(data.body);
            }
        }
        Err("wall response stream closed".to_owned())
    })
    .await
    .map_err(|_| "wall response timed out".to_owned())?
}

fn bind_actions(
    actions: &AppActions,
    context: ActionContext,
) -> BTreeMap<String, BTreeMap<String, AppAction>> {
    actions
        .iter()
        .map(|(app, handlers)| {
            let handlers = handlers
                .iter()
                .map(|(name, handler)| {
                    let handler = handler.clone();
                    let context = context.clone();
                    let bound: AppAction = Arc::new(move |args| handler(context.clone(), args));
                    (name.clone(), bound)
                })
                .collect();
            (app.clone(), handlers)
        })
        .collect()
}

struct CastApps {
    wall_peer: Arc<PeerCore>,
    wall: Arc<WallHost>,
    app_actions: AppActions,
}

impl CastApps {
    async fn open(root: &Path, hub: Option<&HubInvite>) -> Result<Self, Error> {
        let dir = root.join("apps/wall");
        let mut options = BootstrapOptions::new(&dir);
        options.app = Some(DeviceApp::new(crate::APP_ID, None));
        if hub.is_some() {
            configure_relay(&mut options);
        }
        let wall = Arc::new(WallHost::prepare(&mut options, &dir.join("authority")).await?);
        let wall_peer = open_peer(options, CreateIdentityInput::new(APP)).await?;
        let snapshot = wall_peer.snapshot().await?;
        wall.seed(
            &snapshot.social.local_peer,
            Some(&snapshot.device_key),
            Role::Root,
        )
        .await?;
        crate::wall::register(&wall_peer).await?;
        if let Some(hub) = hub {
            join_hub(&wall_peer, hub).await?;
        }
        let mut app_actions = AppActions::new();
        register_cast_actions(&mut app_actions, snapshot.social.local_peer);
        Ok(Self {
            wall_peer,
            wall,
            app_actions,
        })
    }
}

#[derive(Clone, Default)]
struct CommandRoutes {
    members: Arc<RwLock<BTreeMap<String, PersonaCommandHandle>>>,
    peers: Arc<RwLock<BTreeMap<String, Arc<PeerCore>>>>,
    device_peers: Arc<RwLock<BTreeMap<(String, String), Arc<PeerCore>>>>,
    wall: Option<Arc<CastWallInvites>>,
    hub: Option<Arc<HubInvite>>,
}

struct HubInvite {
    key: PeerKey,
    code: String,
}

async fn spawn_hub(root: &Path, executable: &Path) -> Result<(Child, Arc<HubInvite>), Error> {
    let mut child = Command::new(executable)
        .args(["relay-hub", "--app", crate::hub::DEFAULT_APP, "--data"])
        .arg(root.join("apps/relay-hub"))
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let stdout = child.stdout.take().ok_or("relay hub stdout missing")?;
    let mut lines = BufReader::new(stdout).lines();
    let line = timeout(Duration::from_secs(60), lines.next_line())
        .await
        .map_err(|_| "relay hub startup timed out")??
        .ok_or("relay hub exited before startup")?;
    let ready: Value = serde_json::from_str(&line)?;
    if ready["relayHub"] != crate::hub::DEFAULT_APP {
        return Err("unexpected relay hub app".into());
    }
    let hub = Arc::new(HubInvite {
        key: PeerKey::parse(ready["link"].as_str().ok_or("relay hub link missing")?)?,
        code: ready["invite"]
            .as_str()
            .ok_or("relay hub invite missing")?
            .to_owned(),
    });
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    Ok((child, hub))
}

fn configure_relay(options: &mut BootstrapOptions) {
    options.relay = Some(PeerRelayOptions::new(Arc::new(MemoryRelayStore::default())));
    let mut policy = default_profile_policy();
    if let Some(index) = policy
        .disclosure
        .iter()
        .position(|rule| rule.audience == ProfileAudience::Friend)
    {
        let mut friend = policy.disclosure.remove(index);
        friend
            .fields
            .push(ProfileField::Ext(crate::hub::DEFAULT_APP.into()));
        policy.disclosure.insert(0, friend);
    }
    options.profile_disclosure = Some(policy);
}

async fn join_hub(peer: &PeerCore, hub: &HubInvite) -> Result<(), Error> {
    let mut patch = ProfilePatch::default();
    patch.ext = Some([(crate::hub::DEFAULT_APP.to_owned(), Some(json!({"v": 1})))].into());
    peer.profile_update(patch).await?;
    let registered = |app: &AppRegistration| {
        app.id == crate::hub::DEFAULT_APP
            && app
                .relay
                .as_ref()
                .is_some_and(|relay| relay.provides && relay.key == hub.key)
    };
    if peer.apps().list().await?.iter().any(registered) {
        return Ok(());
    }
    let result = peer
        .invites()
        .redeem(InviteInput::new(
            hub.key.clone(),
            crate::hub::DEFAULT_APP.into(),
            hub.code.clone(),
        ))
        .await?;
    if !matches!(result, InviteResult::Joined { .. }) {
        return Err(format!("could not join the cast relay hub: {result:?}").into());
    }
    timeout(Duration::from_secs(60), async {
        loop {
            if peer.apps().list().await?.iter().any(registered) {
                return Ok::<_, Error>(());
            }
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .map_err(|_| "cast relay hub was not registered")?
}

struct CastWallInvites {
    host: Arc<WallHost>,
    peer: Arc<PeerCore>,
    owners: Owners,
    cast: PersonaRoster,
    root: PathBuf,
    peers: Arc<RwLock<BTreeMap<String, Arc<PeerCore>>>>,
    device_peers: Arc<RwLock<BTreeMap<(String, String), Arc<PeerCore>>>>,
}

impl CastWallInvites {
    async fn run(&self, author: &PeerKey, command: &str) -> Result<String, String> {
        if !self.owners.keys.contains(author) {
            return Ok("only a configured cast owner can manage the wall.".into());
        }
        match command.split_whitespace().collect::<Vec<_>>().as_slice() {
            ["/devices", bot] => self.list_devices(bot).await,
            ["/devices", ..] => Ok("use /devices <bot>.".into()),
            ["/link-device", bot, label] => self.link_device(bot, label).await,
            ["/link-device", ..] => Ok("use /link-device <bot> <device>.".into()),
            ["/remove-device", bot, device] => self.remove_device(bot, device).await,
            ["/remove-device", ..] => Ok("use /remove-device <bot> <device>.".into()),
            ["/share-wall", key] => {
                let Ok(recipient) = PeerKey::parse(key) else {
                    return Ok("use /share-wall with the recipient's peer key.".into());
                };
                let invite = self
                    .host
                    .mint_viewer_invite(&self.peer, &recipient)
                    .await
                    .map_err(|_| "could not create the wall invite".to_owned())?;
                serde_json::to_string(&invite)
                    .map_err(|_| "could not encode the wall invite".to_owned())
            }
            ["/share-wall", ..] => Ok("use /share-wall with the recipient's peer key.".into()),
            _ => {
                let reply = host_access_command(&self.peer, &self.cast, command).await?;
                Ok(reply.unwrap_or_else(|| "the wall doesn't manage that app.".into()))
            }
        }
    }

    fn peer(&self, bot: &str) -> Result<Arc<PeerCore>, String> {
        self.peers
            .read()
            .map_err(|error| error.to_string())?
            .get(bot)
            .cloned()
            .ok_or_else(|| format!("unknown or offline bot: {bot}"))
    }

    async fn list_devices(&self, bot: &str) -> Result<String, String> {
        let peer = match self.peer(bot) {
            Ok(peer) => peer,
            Err(_) => return Ok(format!("unknown or offline bot: {bot}")),
        };
        let Some(set) = peer
            .own_device_set()
            .await
            .map_err(|_| "could not read the bot's device history".to_owned())?
        else {
            return Ok("device linking isn't configured for that bot.".into());
        };
        let mut rows = Vec::new();
        for entry in set.devices {
            let status = match entry.status {
                haruspex::devices::DeviceStatus::Active => "active",
                haruspex::devices::DeviceStatus::Suspended => "suspended",
                haruspex::devices::DeviceStatus::Removed => "removed",
                _ => "unknown",
            };
            rows.push((
                entry
                    .key
                    .canonical_text()
                    .map_err(|_| "could not format a device key".to_owned())?,
                status,
            ));
        }
        rows.sort_by(|left, right| left.0.cmp(&right.0));
        Ok(format!(
            "devices for {bot}:\n{}",
            rows.into_iter()
                .map(|(key, status)| format!("{status}\t{key}"))
                .collect::<Vec<_>>()
                .join("\n")
        ))
    }

    async fn remove_device(&self, bot: &str, device: &str) -> Result<String, String> {
        let peer = match self.peer(bot) {
            Ok(peer) => peer,
            Err(_) => return Ok(format!("unknown or offline bot: {bot}")),
        };
        let Ok(device) = PeerKey::parse(device) else {
            return Ok("use /remove-device <bot> <device> with a listed device key.".into());
        };
        let set = peer
            .own_device_set()
            .await
            .map_err(|_| "could not read the bot's device history".to_owned())?
            .ok_or_else(|| "device linking isn't configured for that bot.".to_owned())?;
        if !set.devices.iter().any(|entry| {
            entry.key == device && entry.status == haruspex::devices::DeviceStatus::Active
        }) {
            return Ok("that device isn't active.".into());
        }
        if peer
            .snapshot()
            .await
            .map_err(|_| "could not read the bot.".to_owned())?
            .device_key
            == device
        {
            return Ok("the bot can't remove the device handling this command.".into());
        }
        if peer.remove_device(&device).await.is_err() {
            return Ok("could not remove that device.".into());
        }
        Ok(format!(
            "removed device {} from {bot}.",
            device
                .canonical_text()
                .map_err(|_| "could not format the device key".to_owned())?
        ))
    }

    async fn link_device(&self, bot: &str, label: &str) -> Result<String, String> {
        if label.is_empty()
            || label.len() > 64
            || !label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Ok(
                "use a device label of up to 64 letters, numbers, dashes, or underscores.".into(),
            );
        }
        let peer = match self.peer(bot) {
            Ok(peer) => peer,
            Err(_) => return Ok(format!("unknown or offline bot: {bot}")),
        };
        let identity = (bot.to_owned(), label.to_owned());
        if self
            .device_peers
            .read()
            .map_err(|error| error.to_string())?
            .contains_key(&identity)
        {
            return Ok("that device label is already in use.".into());
        }
        let path = self.root.join("devices").join(bot).join(label);
        if path.exists() {
            return Ok("that device label already has stored data.".into());
        }
        let device = match link_cast_device(&peer, &path).await {
            Ok(device) => device,
            Err(error) => return Ok(format!("could not link the device: {error}")),
        };
        let key = device
            .snapshot()
            .await
            .map_err(|_| "could not read the linked device.".to_owned())?
            .device_key;
        if let Err(_) = peer.rename_device(&key, label).await {
            let _ = peer.remove_device(&key).await;
            let _ = device.shutdown().await;
            return Ok("could not save the private device label.".into());
        }
        self.device_peers
            .write()
            .map_err(|error| error.to_string())?
            .insert(identity, device);
        Ok(format!(
            "linked {label} to {bot} after both devices confirmed the matching words."
        ))
    }
}

async fn link_cast_device(peer: &Arc<PeerCore>, path: &Path) -> Result<Arc<PeerCore>, String> {
    let mut options = BootstrapOptions::new(path);
    options.app = Some(DeviceApp::new(crate::APP_ID, None));
    let bootstrap = open_bootstrap(options)
        .await
        .map_err(|error| format!("could not prepare a new device: {error}"))?;
    if !matches!(bootstrap.state(), BootstrapState::Empty) {
        return Err("the new device already has stored identity data.".into());
    }
    let offer = bootstrap
        .connect_existing()
        .await
        .map_err(|error| format!("could not open a device offer: {error}"))?;
    let link = match peer.link_new_device(&offer, None) {
        Ok(link) => link,
        Err(error) => {
            let _ = bootstrap.cancel().await;
            return Err(format!("could not start the device link: {error}"));
        }
    };
    let compared = timeout(Duration::from_secs(30), async {
        loop {
            let existing = link.state();
            match bootstrap.state() {
                BootstrapState::Failed { error } => return Err(error.to_string()),
                BootstrapState::Linking { offer: Some(offer) }
                    if existing.phase == ExistingDevicePhase::ComparingCode =>
                {
                    if let Some(words) = offer.words {
                        let existing_key = existing.existing_key.as_ref().ok_or_else(|| {
                            "the existing device has no comparison key".to_owned()
                        })?;
                        let expected =
                            link_code(&existing.offer.nonce, existing_key, &existing.offer.key);
                        return Ok(expected == words);
                    }
                }
                _ => {}
            }
            if existing.phase == ExistingDevicePhase::Failed {
                return Err("the existing device refused the link.".into());
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| "the device comparison timed out.".to_owned())
    .and_then(|result| result);
    match compared {
        Ok(true) => {}
        Ok(false) => {
            link.cancel();
            let _ = bootstrap.cancel().await;
            return Err("the devices showed different comparison words.".into());
        }
        Err(error) => {
            link.cancel();
            let _ = bootstrap.cancel().await;
            return Err(error);
        }
    }
    if !link.confirm(true) {
        let _ = bootstrap.cancel().await;
        return Err("the existing device could not confirm the comparison.".into());
    }
    if let Err(error) = bootstrap.confirm_link(true) {
        link.cancel();
        let _ = bootstrap.cancel().await;
        return Err(format!(
            "the new device could not confirm the comparison: {error}"
        ));
    }
    timeout(Duration::from_secs(30), async {
        loop {
            match bootstrap.state() {
                BootstrapState::Ready { peer }
                    if link.state().phase == ExistingDevicePhase::Done =>
                {
                    return Ok(peer);
                }
                BootstrapState::Failed { error } => return Err(error.to_string()),
                _ if link.state().phase == ExistingDevicePhase::Failed => {
                    return Err("the existing device failed to finish the link.".into());
                }
                _ => sleep(Duration::from_millis(20)).await,
            }
        }
    })
    .await
    .map_err(|_| "the device link timed out.".to_owned())?
}

pub(super) async fn run(args: &[String]) -> Result<(), Error> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.data/cast");
    let (_hub_process, hub) = spawn_hub(&root, &std::env::current_exe()?).await?;
    run_at(args, &root, Some(hub), tokio::signal::ctrl_c()).await
}

async fn run_at(
    args: &[String],
    root: &Path,
    hub: Option<Arc<HubInvite>>,
    stopped: impl std::future::Future<Output = io::Result<()>>,
) -> Result<(), Error> {
    let world: Value = serde_json::from_str(WORLD)?;
    let people = world["people"].as_object().ok_or("world has no cast")?;
    let mut subset = None;
    let mut owner = None;
    let (links, args) = match args {
        [command, rest @ ..] if command == "cast-links" => (true, rest),
        _ => (false, args),
    };
    for pair in args.chunks(2) {
        match pair {
            [flag, names] if flag == "--cast" && subset.is_none() => subset = Some(names),
            [flag, key] if flag == "--owner" && owner.is_none() => owner = Some(key.as_str()),
            _ => return Err(format!("invalid arguments: {pair:?}; see --help").into()),
        }
    }
    let mut selected = Vec::new();
    for name in subset.map_or_else(
        || people.keys().map(String::as_str).collect(),
        |names| names.split(',').collect::<Vec<_>>(),
    ) {
        if !people.contains_key(name) {
            return Err(format!(
                "unknown cast member {name:?}; choose from {}",
                people.keys().cloned().collect::<Vec<_>>().join(", ")
            )
            .into());
        }
        if selected.contains(&name) {
            return Err(format!("duplicate cast member {name}").into());
        }
        selected.push(name);
    }

    let owners = Owners::load(root, owner)?;
    let cast = PersonaRoster::default();
    if owners.any {
        eprintln!(
            "owner=any: anyone who can friend these bots can command them: local testing only"
        );
    }
    let apps = CastApps::open(root, hub.as_deref()).await?;
    let mut routes = CommandRoutes::default();
    routes.hub = hub;
    routes.wall = Some(Arc::new(CastWallInvites {
        host: apps.wall.clone(),
        peer: apps.wall_peer.clone(),
        owners: owners.clone(),
        cast: cast.clone(),
        root: root.to_path_buf(),
        peers: routes.peers.clone(),
        device_peers: routes.device_peers.clone(),
    }));
    let wall = &apps.wall;
    if owners.keys.is_empty() {
        tracing::warn!("wall has no administrator; start the cast with --owner");
    }
    for owner in &owners.keys {
        wall.seed(owner, None, Role::Admin).await?;
    }
    let wall_live = wall.clone().start_live(apps.wall_peer.clone())?;
    let wall_allowed = Arc::new(tokio::sync::Mutex::new(owners.keys.clone()));
    let wall_peer = apps.wall_peer.clone();
    let allowed = wall_allowed.clone();
    let accept_wall_friends = tokio::spawn(async move {
        if let Err(error) = crate::wall::accept_seeded_friends(&wall_peer, &allowed).await {
            tracing::error!(%error, "wall friend request handler stopped");
        }
    });
    let (stop, stopping) = watch::channel(());
    let mut members = JoinSet::new();
    let mut wall_friendships = JoinSet::new();
    let result = async {
        let wall_link = describe_link(APP, &wait_online(&apps.wall_peer).await?)?;
        let mut lines = Vec::new();
        let mut cast_links = Vec::new();
        for name in selected {
            let (mut member, link) = Member::new(
                name,
                &people[name],
                root,
                owners.clone(),
                &apps.app_actions,
                cast.clone(),
                routes.clone(),
            )
            .await?;
            let member_peer = member.peer.as_ref().ok_or("cast member has no peer")?.clone();
            let member_key = member_peer.snapshot().await?.social.local_peer;
            // fritzi and the yard bots start as friends without app access so they can ask for it.
            let asks = name == "fritzi" || name.starts_with("yard-");
            if !asks || owners.keys.contains(&member_key) {
                let role = if name == "sluggo" { Role::Viewer } else { Role::Member };
                wall.seed_cast_member(&member_peer, &owners.keys, role).await?;
            }
            wall_allowed.lock().await.insert(member_key);
            let wall_peer = apps.wall_peer.clone();
            let member_name = name.to_owned();
            wall_friendships.spawn(async move {
                if let Err(error) = crate::wall::connect_cast_member(&member_peer, &wall_peer).await {
                    tracing::warn!(member = %member_name, %error, "could not connect cast member to wall");
                }
            });
            lines.push(link.line);
            cast_links.push(link.json);
            let stopping = stopping.clone();
            members.spawn(async move {
                member
                    .run(stopping)
                    .await
                    .map_err(|error| format!("{}: {error}", member.name))
            });
        }
        // the necropolis apps read this file in local development to find the wall.
        let links_json = cast_manifest(cast_links, wall_link.json);
        fs::write(root.join("links.json"), format!("{links_json:#}\n"))?;
        if links {
            println!("{}\napps\n{}", lines.join("\n"), wall_link.line);
        } else {
            for line in lines {
                tracing::info!("{line}");
            }
            tracing::info!(app = APP, "{}", wall_link.line);
        }
        tokio::select! {
            result = stopped => result?,
            Some(result) = members.join_next() => result??,
        }
        Ok::<_, Error>(())
    }
    .await;
    stop.send_replace(());
    accept_wall_friends.abort();
    if let Err(error) = accept_wall_friends.await {
        if !error.is_cancelled() {
            tracing::error!(%error, "wall friend request task failed");
        }
    }
    wall_friendships.abort_all();
    while let Some(joined) = wall_friendships.join_next().await {
        if let Err(error) = joined {
            if !error.is_cancelled() {
                tracing::error!(%error, "cast wall connection task failed");
            }
        }
    }
    let mut result = result;
    while let Some(exited) = members.join_next().await {
        let closed = exited
            .map_err(Error::from)
            .and_then(|closed| closed.map_err(Error::from));
        if let Err(error) = closed {
            tracing::error!(%error, "cast member shutdown failed");
            result = result.and(Err(error));
        }
    }
    let device_peers: Vec<_> = routes
        .device_peers
        .read()
        .map(|devices| devices.values().cloned().collect())
        .unwrap_or_default();
    for peer in device_peers {
        if let Err(error) = peer.shutdown().await {
            tracing::error!(%error, "cast device shutdown failed");
            result = result.and(Err(Error::from(error)));
        }
    }
    drop(wall_live);
    let closed = apps.wall_peer.shutdown().await;
    result.and(closed.map_err(Error::from))
}

#[derive(Clone, Default)]
struct Owners {
    keys: HashSet<PeerKey>,
    any: bool,
}

impl Owners {
    fn load(root: &Path, owner: Option<&str>) -> Result<Self, Error> {
        let path = root.join("owner");
        let any = owner == Some("any");
        let parse = |text: &str| {
            text.split(',')
                .map(|key| PeerKey::parse(key.trim()))
                .collect::<Result<HashSet<_>, _>>()
        };
        let keys = if let Some(text) = owner.filter(|_| !any) {
            let keys = parse(text)?;
            let mut canonical = keys
                .iter()
                .map(PeerKey::canonical_text)
                .collect::<Result<Vec<_>, _>>()?;
            canonical.sort_unstable();
            fs::create_dir_all(root)?;
            fs::write(path, format!("{}\n", canonical.join(",")))?;
            keys
        } else {
            match fs::read_to_string(path) {
                Ok(text) => parse(&text)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => HashSet::new(),
                Err(error) => return Err(error.into()),
            }
        };
        Ok(Self { keys, any })
    }

    fn prepare_commands(&self, persona: &mut CastPersona) {
        if let Some(commands) = persona
            .chat
            .as_mut()
            .and_then(|chat| chat.commands.as_mut())
        {
            for command in ["/link-device", "/remove-device", "/devices"] {
                if !commands.enabled.iter().any(|enabled| enabled == command) {
                    commands.enabled.push(command.to_owned());
                }
            }
            if self.any {
                commands.scope = CastPersonaCommandScope::Anyone;
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Control {
    Pause,
    Resume,
}

struct Member {
    name: String,
    profile: CreateIdentityInput,
    data_dir: PathBuf,
    owners: Owners,
    app_actions: AppActions,
    cast: PersonaRoster,
    routes: CommandRoutes,
    clock: Arc<SystemClock>,
    ids: Arc<RandomIds>,
    commands: mpsc::UnboundedReceiver<Control>,
    control_tx: mpsc::UnboundedSender<Control>,
    peer: Option<Arc<PeerCore>>,
    engine: Option<PersonaEngine>,
    flap: Option<(i64, i64)>,
}

impl Member {
    async fn new(
        name: &str,
        person: &Value,
        root: &Path,
        owners: Owners,
        app_actions: &AppActions,
        cast: PersonaRoster,
        routes: CommandRoutes,
    ) -> Result<(Self, Link), Error> {
        let mut profile = CreateIdentityInput::new(person["name"].as_str().ok_or("missing name")?);
        profile.bio = Some(person["bio"].as_str().ok_or("missing bio")?.to_owned());
        profile.accent = person["accent"].as_i64();
        let (control_tx, commands) = mpsc::unbounded_channel();
        let mut member = Self {
            name: name.to_owned(),
            profile,
            data_dir: root.join(name),
            owners,
            app_actions: app_actions.clone(),
            cast,
            routes,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(RandomIds),
            commands,
            control_tx,
            peer: None,
            engine: None,
            flap: None,
        };
        let snapshot = member.open().await?;
        Ok((member, describe_link(name, &snapshot)?))
    }

    async fn open(&mut self) -> Result<PeerSnapshot, Error> {
        let mut persona = load_persona(&self.name)?;
        if let Some(presence) = &persona.presence {
            self.flap = Some((
                parse_duration(&presence.online_for)?,
                parse_duration(&presence.offline_for)?,
            ));
        }
        self.owners.prepare_commands(&mut persona);

        let mut options = BootstrapOptions::new(&self.data_dir);
        options.app = Some(DeviceApp::new(crate::APP_ID, None));
        options.clock = Some(self.clock.clone());
        options.ids = Some(self.ids.clone());
        if self.routes.hub.is_some() {
            configure_relay(&mut options);
        }
        // use the bootstrap request store without hosting any app on a cast member.
        options.admin_authority = Some(Arc::new(SqliteAdminAuthority::new(
            sqlite::open(&self.data_dir).await?,
            Vec::new(),
            self.clock.clone(),
            Arc::new(crate::wall::WallKnockEvents),
            None,
            Vec::new(),
        )));
        let peer = open_peer(options, self.profile.clone()).await?;
        let snapshot = wait_online(&peer).await?;
        if let Some(hub) = &self.routes.hub {
            join_hub(&peer, hub).await?;
        }
        self.cast
            .write()
            .map_err(|error| error.to_string())?
            .insert(
                self.name.clone(),
                PersonaCastMember {
                    name: self.name.clone(),
                    key: snapshot.social.local_peer.clone(),
                    persona: persona.clone(),
                },
            );
        if let Some(actions) = &mut persona.app_use {
            actions.retain(|action| {
                let registered = self
                    .app_actions
                    .get(&action.app)
                    .is_some_and(|actions| actions.contains_key(&action.action));
                if !registered {
                    tracing::warn!(member = %self.name, app = %action.app, action = %action.action,
                        "scheduled persona action is not registered");
                }
                registered
            });
        }
        let control = |command| -> HostAction {
            let sender = self.control_tx.clone();
            Arc::new(move || {
                let result = sender.send(command);
                Box::pin(async move { result.map_err(|_| "cast host stopped".into()) })
            })
        };
        let routes = self.routes.clone();
        let director: PersonaDirector = Arc::new(move |author, target, command| {
            let routes = routes.clone();
            Box::pin(async move {
                if target == APP {
                    return match routes.wall {
                        Some(wall) => wall.run(&author, &command).await.map(Some),
                        None => Ok(None),
                    };
                }
                let handle = routes
                    .members
                    .read()
                    .map_err(|error| error.to_string())?
                    .get(&target)
                    .cloned();
                match handle {
                    Some(handle) => handle.run_command(author, command).await.map(Some),
                    None => Ok(None),
                }
            })
        });
        let engine = start_persona(
            peer.clone(),
            persona,
            self.clock.clone(),
            self.ids.clone(),
            PersonaOptions {
                owners: self.owners.keys.clone(),
                app_actions: bind_actions(
                    &self.app_actions,
                    ActionContext {
                        member: self.name.clone(),
                        peer: peer.clone(),
                    },
                ),
                host_controls: Some(HostControls {
                    pause: control(Control::Pause),
                    resume: control(Control::Resume),
                }),
                cast: self.cast.clone(),
                director: Some(director),
            },
        )
        .await?;
        self.routes
            .members
            .write()
            .map_err(|error| error.to_string())?
            .insert(self.name.clone(), engine.command_handle());
        self.routes
            .peers
            .write()
            .map_err(|error| error.to_string())?
            .insert(self.name.clone(), peer.clone());
        self.peer = Some(peer);
        self.engine = Some(engine);
        Ok(snapshot)
    }

    async fn control(&mut self, control: Control) -> Result<(), Error> {
        match control {
            Control::Pause => {
                self.routes
                    .members
                    .write()
                    .map_err(|error| error.to_string())?
                    .remove(&self.name);
                self.routes
                    .peers
                    .write()
                    .map_err(|error| error.to_string())?
                    .remove(&self.name);
                if let Some(peer) = self.peer.take() {
                    // the old engine owns the /offline resume timer until the endpoint reopens.
                    peer.shutdown().await?;
                    tracing::info!(member = %self.name, "cast endpoint paused");
                }
            }
            Control::Resume if self.peer.is_none() => {
                if let Some(engine) = self.engine.take() {
                    if let Err(error) = engine.close().await {
                        tracing::error!(member = %self.name, %error, "previous persona engine failed");
                    }
                }
                self.open().await?;
                tracing::info!(member = %self.name, "cast endpoint resumed");
            }
            Control::Resume => {}
        }
        Ok(())
    }

    async fn run(&mut self, mut stop: watch::Receiver<()>) -> Result<(), Error> {
        let result = async {
            loop {
                let (flap_tx, flap_rx) = oneshot::channel();
                let cancel = if let Some((online, offline)) = self.flap {
                    let delay = if self.peer.is_some() { online } else { offline };
                    let at = UnixMillis::new(self.clock.now().get() + delay)?;
                    Some(self.clock.schedule(
                        at,
                        Box::new(move || {
                            let _ = flap_tx.send(());
                        }),
                    ))
                } else {
                    None
                };
                let control = tokio::select! {
                    _ = stop.changed() => None,
                    Some(command) = self.commands.recv() => Some(command),
                    Ok(()) = flap_rx, if cancel.is_some() => Some(if self.peer.is_some() {
                        Control::Pause
                    } else {
                        Control::Resume
                    }),
                };
                if let Some(cancel) = cancel {
                    cancel.cancel();
                }
                let Some(control) = control else {
                    return Ok::<_, Error>(());
                };
                self.control(control).await?;
            }
        }
        .await;
        self.routes
            .members
            .write()
            .map_err(|error| error.to_string())?
            .remove(&self.name);
        self.routes
            .peers
            .write()
            .map_err(|error| error.to_string())?
            .remove(&self.name);
        let engine = match self.engine.take() {
            Some(engine) => engine.close().await.map_err(Error::from),
            None => Ok(()),
        };
        let endpoint = match self.peer.take() {
            Some(peer) => peer.shutdown().await.map_err(Error::from),
            None => Ok(()),
        };
        result.and(engine).and(endpoint)
    }
}

async fn open_peer(
    options: BootstrapOptions,
    mut profile: CreateIdentityInput,
) -> Result<Arc<PeerCore>, Error> {
    let bootstrap = open_bootstrap(options).await?;
    if matches!(bootstrap.state(), BootstrapState::Empty) {
        let mut settings = BootstrapSettings::default();
        settings.reachability = Some(Reachability::Open);
        profile.settings = Some(settings);
        bootstrap.create_identity(profile).await?;
    }
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        return Err("hosted peer is not ready".into());
    };
    Ok(peer)
}

struct Link {
    line: String,
    json: Value,
}

fn cast_manifest(cast: Vec<Value>, wall_link: Value) -> Value {
    json!({ "v": 1, "cast": cast, "apps": { (APP): wall_link } })
}

fn describe_link(name: &str, snapshot: &PeerSnapshot) -> Result<Link, Error> {
    let link = snapshot.social.local_peer.canonical_text()?;
    let device = snapshot.device_key.canonical_text()?;
    device
        .strip_prefix("ed25519-v1:")
        .ok_or("expected an Ed25519 iroh device key")?;
    Ok(Link {
        line: format!("{name}\tnode id: {device}\tfriend link: {link}"),
        json: serde_json::json!({ "name": name, "node": device, "link": link }),
    })
}

async fn wait_online(peer: &PeerCore) -> Result<PeerSnapshot, Error> {
    timeout(Duration::from_secs(15), async {
        loop {
            let snapshot = peer.snapshot().await?;
            match snapshot.connection {
                TransportStatus::Online => return Ok(snapshot),
                TransportStatus::Offline => return Err("iroh endpoint failed to start".into()),
                _ => sleep(Duration::from_millis(50)).await,
            }
        }
    })
    .await
    .map_err(|_| "timed out waiting for the iroh endpoint")?
}
