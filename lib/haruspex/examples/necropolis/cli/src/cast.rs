use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::Duration,
};

use haruspex::{
    acl::Role,
    identity::PeerKey,
    peer::{
        bootstrap::{
            open_bootstrap, BootstrapOptions, BootstrapSettings, BootstrapState,
            CreateIdentityInput,
        },
        Clock, PeerCore, PeerSnapshot, RandomIds, SystemClock, TransportStatus,
    },
    social::{Reachability, UnixMillis},
    testing::{
        peer::{
            load_persona, parse_duration, start_persona, ActionFuture, AppAction, HostAction,
            HostControls, PersonaCastMember, PersonaCommandHandle, PersonaDirector, PersonaEngine,
            PersonaOptions, PersonaRoster,
        },
        world::persona::{CastPersona, CastPersonaCommandScope},
    },
};
use serde_json::Value;
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::{sleep, timeout},
};

use crate::Error;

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

pub(crate) struct CastApps {
    pub(crate) wall_peer: Arc<PeerCore>,
    pub(crate) app_actions: AppActions,
}

impl CastApps {
    async fn open(root: &Path) -> Result<Self, Error> {
        let wall_peer = open_peer(
            BootstrapOptions::new(root.join("apps/wall")),
            CreateIdentityInput::new("necropolis wall"),
        )
        .await?;
        Ok(Self {
            wall_peer,
            app_actions: AppActions::new(),
        })
    }
}

pub(super) async fn run(args: &[String]) -> Result<(), Error> {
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

    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.data/cast");
    let owners = Owners::load(&root, owner)?;
    let cast = PersonaRoster::default();
    let routes = Arc::new(RwLock::new(BTreeMap::new()));
    if owners.any {
        eprintln!(
            "owner=any: anyone who can friend these bots can command them: local testing only"
        );
    }
    let mut apps = CastApps::open(&root).await?;
    let wall_key = apps.wall_peer.snapshot().await?.social.local_peer;
    crate::wall::register_cast_actions(&mut apps.app_actions, wall_key);
    let wall = Arc::new(
        crate::wall::WallHost::open(&apps.wall_peer, &root.join("apps/wall/authority")).await?,
    );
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
        let wall_link = describe_link("wall", &wait_online(&apps.wall_peer).await?)?;
        let mut lines = Vec::new();
        let mut cast_links = Vec::new();
        for name in selected {
            let (mut member, link) = Member::new(
                name,
                &people[name],
                &root,
                owners.clone(),
                &apps.app_actions,
                cast.clone(),
                routes.clone(),
            )
            .await?;
            let snapshot = member
                .peer
                .as_ref()
                .ok_or("cast member has no peer")?
                .snapshot()
                .await?;
            let role = if owners.keys.contains(&snapshot.social.local_peer) {
                Role::Admin
            } else {
                match name {
                    "sluggo" => Role::Viewer,
                    "fritzi" => Role::Blocked,
                    _ => Role::Member,
                }
            };
            wall.seed(
                &snapshot.social.local_peer,
                Some(&snapshot.device_key),
                role,
            )
            .await?;
            wall_allowed.lock().await.insert(snapshot.social.local_peer.clone());
            let member_peer = member.peer.as_ref().ok_or("cast member has no peer")?.clone();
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
        let links_json =
            serde_json::json!({ "v": 1, "cast": cast_links, "apps": { "wall": wall_link.json } });
        fs::write(root.join("links.json"), format!("{links_json:#}\n"))?;
        if links {
            println!("{}\napps\n{}", lines.join("\n"), wall_link.line);
        } else {
            for line in lines {
                tracing::info!("{line}");
            }
            tracing::info!(app = "wall", "{}", wall_link.line);
        }
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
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
        if self.any {
            if let Some(commands) = persona
                .chat
                .as_mut()
                .and_then(|chat| chat.commands.as_mut())
            {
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
    routes: Arc<RwLock<BTreeMap<String, PersonaCommandHandle>>>,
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
        routes: Arc<RwLock<BTreeMap<String, PersonaCommandHandle>>>,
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
        options.clock = Some(self.clock.clone());
        options.ids = Some(self.ids.clone());
        let peer = open_peer(options, self.profile.clone()).await?;
        let snapshot = wait_online(&peer).await?;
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
                let handle = routes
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
            .write()
            .map_err(|error| error.to_string())?
            .insert(self.name.clone(), engine.command_handle());
        self.peer = Some(peer);
        self.engine = Some(engine);
        Ok(snapshot)
    }

    async fn control(&mut self, control: Control) -> Result<(), Error> {
        match control {
            Control::Pause => {
                self.routes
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

fn describe_link(name: &str, snapshot: &PeerSnapshot) -> Result<Link, Error> {
    let link = snapshot.social.local_peer.canonical_text()?;
    let device = snapshot.device_key.canonical_text()?;
    let node = device
        .strip_prefix("ed25519-v1:")
        .ok_or("expected an Ed25519 iroh device key")?;
    Ok(Link {
        line: format!("{name}\tnode id: {node}\tfriend link: {link}"),
        json: serde_json::json!({ "name": name, "node": node, "link": link }),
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
