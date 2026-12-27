use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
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
    testing::peer::{
        load_persona, parse_duration, start_persona, ActionFuture, AppAction, CastPersona,
        CastPersonaCommandScope, CastPersonaCommands, HostAction, HostControls, PersonaEngine,
        PersonaOptions,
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
    if owners.any {
        eprintln!(
            "owner=any: anyone who can friend these bots can command them: local testing only"
        );
    }
    let apps = CastApps::open(&root).await?;
    let wall =
        crate::wall::WallHost::open(&apps.wall_peer, &root.join("apps/wall/authority")).await?;
    if owners.keys.is_empty() {
        tracing::warn!("wall has no administrator; start the cast with --owner");
    }
    for owner in &owners.keys {
        wall.seed(owner, None, Role::Admin).await?;
    }
    let (stop, stopping) = watch::channel(());
    let mut members = JoinSet::new();
    let result = async {
        let wall_link = describe_link("wall", &wait_online(&apps.wall_peer).await?)?;
        let mut lines = Vec::new();
        for name in selected {
            let (mut member, link) = Member::new(
                name,
                &people[name],
                &root,
                owners.clone(),
                &apps.app_actions,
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
            lines.push(link);
            let stopping = stopping.clone();
            members.spawn(async move {
                member
                    .run(stopping)
                    .await
                    .map_err(|error| format!("{}: {error}", member.name))
            });
        }
        if links {
            println!("{}\napps\n{wall_link}", lines.join("\n"));
        } else {
            for line in lines {
                tracing::info!("{line}");
            }
            tracing::info!(app = "wall", "{wall_link}");
        }
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            Some(result) = members.join_next() => result??,
        }
        Ok::<_, Error>(())
    }
    .await;
    stop.send_replace(());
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
        if let Some(chat) = &mut persona.chat {
            let commands = chat.commands.get_or_insert_with(|| CastPersonaCommands {
                scope: CastPersonaCommandScope::Anyone,
                enabled: Vec::new(),
            });
            if self.any {
                commands.scope = CastPersonaCommandScope::Anyone;
            }
            if !commands.enabled.iter().any(|name| name == "/help") {
                commands.enabled.push("/help".into());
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
    ) -> Result<(Self, String), Error> {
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
            },
        )
        .await?;
        self.peer = Some(peer);
        self.engine = Some(engine);
        Ok(snapshot)
    }

    async fn control(&mut self, control: Control) -> Result<(), Error> {
        match control {
            Control::Pause => {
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

fn describe_link(name: &str, snapshot: &PeerSnapshot) -> Result<String, Error> {
    let link = snapshot.social.local_peer.canonical_text()?;
    let device = snapshot.device_key.canonical_text()?;
    let node = device
        .strip_prefix("ed25519-v1:")
        .ok_or("expected an Ed25519 iroh device key")?;
    Ok(format!("{name}\tnode id: {node}\tfriend link: {link}"))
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
