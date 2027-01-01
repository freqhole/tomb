//! deterministic cast behavior over the peer facade and host-supplied actions.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock,
    },
};

use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

use crate::{
    identity::PeerKey,
    knock::KnockScope,
    peer::{
        bootstrap::BootstrapError, Cancel, ChatEvent, Clock, IdSource, InviteInput, InviteResult,
        PeerCore, PeerEvent, ProfilePatch, StoredChatMessage,
    },
    social::{FriendRequestStatus, OrderedPage, RequestId, UnixMillis},
    testing::world::{
        cast::CastSeed,
        persona::{
            CastPersona, CastPersonaAnswer, CastPersonaChat, CastPersonaChatBehavior,
            CastPersonaCommandScope, CastPersonaDecision, CastPersonaFriendRequest,
            CastPersonaTrigger, CastPersonaTriggerMatch,
        },
    },
};

#[cfg(test)]
#[path = "persona_tests.rs"]
mod tests;

mod access;

pub use access::host_access_command;

pub type ActionFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
pub type AppAction = Arc<dyn Fn(BTreeMap<String, String>) -> ActionFuture + Send + Sync>;
pub type HostAction = Arc<dyn Fn() -> ActionFuture + Send + Sync>;
pub type DirectorFuture = Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send>>;
pub type PersonaDirector = Arc<dyn Fn(PeerKey, String, String) -> DirectorFuture + Send + Sync>;

#[derive(Clone)]
pub struct PersonaCastMember {
    pub name: String,
    pub key: PeerKey,
    pub persona: CastPersona,
}

pub type PersonaRoster = Arc<RwLock<BTreeMap<String, PersonaCastMember>>>;

pub struct HostControls {
    pub pause: HostAction,
    pub resume: HostAction,
}

#[derive(Default)]
pub struct PersonaOptions {
    pub owners: HashSet<PeerKey>,
    pub app_actions: BTreeMap<String, BTreeMap<String, AppAction>>,
    pub host_controls: Option<HostControls>,
    pub cast: PersonaRoster,
    pub director: Option<PersonaDirector>,
}

/// loads the named persona through the existing validated bootstrap world loader.
pub fn load_persona(name: &str) -> Result<CastPersona, BootstrapError> {
    Ok(CastSeed::load(name.to_owned())?.persona())
}

enum Event {
    Requests,
    Message {
        thread: String,
        id: String,
    },
    DirectedCommand {
        author: PeerKey,
        text: String,
        result: oneshot::Sender<Result<String, String>>,
    },
    Answer {
        timer: String,
        from: PeerKey,
        id: RequestId,
        decision: Decision,
    },
    App {
        timer: String,
        app: String,
        action: String,
        every: i64,
    },
    Resume {
        timer: String,
    },
    #[cfg(test)]
    Barrier(tokio::sync::oneshot::Sender<()>),
    Stop,
}

#[derive(Clone, Copy)]
enum Decision {
    Accept,
    Decline,
    Ignore,
}

pub struct PersonaEngine {
    closed: Arc<AtomicBool>,
    subscriptions: Vec<Cancel>,
    tx: mpsc::UnboundedSender<Event>,
    task: Option<JoinHandle<Result<(), String>>>,
}

#[derive(Clone)]
pub struct PersonaCommandHandle {
    tx: mpsc::UnboundedSender<Event>,
}

impl PersonaCommandHandle {
    pub async fn run_command(
        &self,
        author: PeerKey,
        text: impl Into<String>,
    ) -> Result<String, String> {
        let (result, response) = oneshot::channel();
        self.tx
            .send(Event::DirectedCommand {
                author,
                text: text.into(),
                result,
            })
            .map_err(|_| "persona engine is closed".to_owned())?;
        response
            .await
            .map_err(|_| "persona engine is closed".to_owned())?
    }
}

impl PersonaEngine {
    /// stops subscriptions and scheduled work, waits for in-flight work, and reports failures.
    pub async fn close(mut self) -> Result<(), String> {
        self.stop();
        self.task
            .take()
            .expect("persona task exists")
            .await
            .map_err(|error| error.to_string())?
    }

    fn stop(&self) {
        self.closed.store(true, Ordering::SeqCst);
        for subscription in &self.subscriptions {
            subscription.cancel();
        }
        let _ = self.tx.send(Event::Stop);
    }

    pub fn command_handle(&self) -> PersonaCommandHandle {
        PersonaCommandHandle {
            tx: self.tx.clone(),
        }
    }
}

impl Drop for PersonaEngine {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Runtime {
    peer: Arc<PeerCore>,
    persona: CastPersona,
    chat: Option<CastPersonaChat>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdSource>,
    options: PersonaOptions,
    local: PeerKey,
    tx: mpsc::UnboundedSender<Event>,
    closed: Arc<AtomicBool>,
    timers: HashMap<String, Cancel>,
    request_timers: HashSet<String>,
    requests: HashSet<(PeerKey, String)>,
    messages: HashSet<String>,
    next_request: Option<Policy>,
    cycle: usize,
    resume_timer: Option<String>,
    failures: Vec<String>,
}

#[derive(Clone)]
enum Policy {
    Config(CastPersonaFriendRequest),
    Ignore,
}

/// starts one engine for an opened peer. the host owns endpoint lifecycle and app handlers.
pub async fn start_persona(
    peer: Arc<PeerCore>,
    persona: CastPersona,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdSource>,
    options: PersonaOptions,
) -> Result<PersonaEngine, String> {
    let local = peer
        .snapshot()
        .await
        .map_err(|error| error.to_string())?
        .social
        .local_peer;
    if let Some(request) = &persona.friend_request {
        if request.answer == CastPersonaAnswer::Delayed {
            duration(
                request
                    .after
                    .as_deref()
                    .ok_or("delayed request needs a duration")?,
            )?;
            request.decision.ok_or("delayed request needs a decision")?;
        }
    }
    for action in persona.app_use.iter().flatten() {
        let after = duration(&action.every)?;
        let at = clock
            .now()
            .get()
            .checked_add(after)
            .ok_or("persona timer overflow")?;
        UnixMillis::new(at).map_err(str::to_owned)?;
        if !options
            .app_actions
            .get(&action.app)
            .is_some_and(|actions| actions.contains_key(&action.action))
        {
            return Err(format!(
                "persona app action unavailable: {}/{}",
                action.app, action.action
            ));
        }
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    let closed = Arc::new(AtomicBool::new(false));
    let mut runtime = Runtime {
        peer,
        chat: persona.chat.clone(),
        persona,
        clock,
        ids,
        options,
        local,
        tx: tx.clone(),
        closed: closed.clone(),
        timers: HashMap::new(),
        request_timers: HashSet::new(),
        requests: HashSet::new(),
        messages: HashSet::new(),
        next_request: None,
        cycle: 0,
        resume_timer: None,
        failures: Vec::new(),
    };
    for action in runtime.persona.app_use.clone().unwrap_or_default() {
        let every = duration(&action.every)?;
        if let Err(error) = runtime.schedule_app(action.app, action.action, every) {
            for (_, timer) in runtime.timers.drain() {
                timer.cancel();
            }
            return Err(error);
        }
    }
    let request_tx = tx.clone();
    let request_subscription = runtime.peer.subscribe_events(Arc::new(move |event| {
        if matches!(event, PeerEvent::InboxEntry { ref entry } if entry.kind == "friend-request") {
            let _ = request_tx.send(Event::Requests);
        }
    }));
    let chat_tx = tx.clone();
    let chat_subscription = runtime.peer.chat().subscribe(Arc::new(move |event| {
        if let ChatEvent::Message { thread, message } = event {
            let _ = chat_tx.send(Event::Message {
                thread,
                id: message,
            });
        }
    }));
    let _ = tx.send(Event::Requests);
    let task = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            if matches!(event, Event::Stop) || runtime.closed.load(Ordering::SeqCst) {
                break;
            }
            if let Err(error) = runtime.handle(event).await {
                tracing::error!(
                    code = "testing.persona_action_failed",
                    "persona action failed"
                );
                runtime.failures.push(error);
            }
        }
        for (_, timer) in runtime.timers.drain() {
            timer.cancel();
        }
        match runtime.failures.into_iter().next() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    });
    Ok(PersonaEngine {
        closed,
        subscriptions: vec![request_subscription, chat_subscription],
        tx,
        task: Some(task),
    })
}

pub use start_persona as start;

fn duration(value: &str) -> Result<i64, String> {
    crate::testing::world::duration::parse_duration(value)
}

fn words(value: &str) -> Vec<&str> {
    let mut result = Vec::new();
    let mut start = None;
    for (index, ch) in value.char_indices() {
        if ch.is_alphanumeric() || ch == '_' {
            start.get_or_insert(index);
        } else if let Some(start) = start.take() {
            result.push(&value[start..index]);
        }
    }
    if let Some(start) = start {
        result.push(&value[start..]);
    }
    result
}

fn word_match(text: &str, phrase: &str) -> bool {
    let text = words(text);
    let phrase = words(phrase);
    !phrase.is_empty()
        && text.windows(phrase.len()).any(|window| {
            window
                .iter()
                .zip(&phrase)
                .all(|(word, expected)| word.eq_ignore_ascii_case(expected))
        })
}

fn trigger_matches(trigger: &CastPersonaTrigger, text: &str) -> bool {
    match trigger.match_kind {
        CastPersonaTriggerMatch::Exact => trigger.phrase == text,
        CastPersonaTriggerMatch::Word => word_match(text, &trigger.phrase),
    }
}

impl Runtime {
    fn schedule(
        &mut self,
        after: i64,
        make: impl FnOnce(String) -> Event,
    ) -> Result<String, String> {
        let at = self
            .clock
            .now()
            .get()
            .checked_add(after)
            .ok_or("persona timer overflow")?;
        let at = UnixMillis::new(at).map_err(str::to_owned)?;
        let id = self.ids.next("persona-timer");
        let tx = self.tx.clone();
        let event = make(id.clone());
        let cancel = self.clock.schedule(
            at,
            Box::new(move || {
                let _ = tx.send(event);
            }),
        );
        self.timers.insert(id.clone(), cancel);
        Ok(id)
    }

    fn schedule_app(&mut self, app: String, action: String, every: i64) -> Result<(), String> {
        self.schedule(every, |timer| Event::App {
            timer,
            app,
            action,
            every,
        })?;
        Ok(())
    }

    async fn handle(&mut self, event: Event) -> Result<(), String> {
        match event {
            Event::Requests => self.scan_requests().await,
            Event::Message { thread, id } => self.message(&thread, &id).await,
            Event::DirectedCommand {
                author,
                text,
                result,
            } => {
                let _ = result.send(self.command_text(&author, &text, None).await);
                Ok(())
            }
            Event::Answer {
                timer,
                from,
                id,
                decision,
            } => {
                if self.timers.remove(&timer).is_none() {
                    return Ok(());
                }
                self.request_timers.remove(&timer);
                let snapshot = self.peer.snapshot().await.map_err(|e| e.to_string())?;
                if snapshot.social.pending_requests.iter().any(|r| {
                    r.request_id == id
                        && r.from.key == from
                        && r.status == FriendRequestStatus::Pending
                        && !r.envelope.is_deleted()
                        && r.expires_at.is_none_or(|at| at > self.clock.now())
                }) {
                    self.answer(&from, &id, decision).await?;
                }
                Ok(())
            }
            Event::App {
                timer,
                app,
                action,
                every,
            } => {
                if self.timers.remove(&timer).is_none() {
                    return Ok(());
                }
                self.app_action(&app, &action, BTreeMap::new()).await?;
                self.schedule_app(app, action, every)
            }
            Event::Resume { timer } => {
                if self.timers.remove(&timer).is_none() {
                    return Ok(());
                }
                self.resume_timer = None;
                if let Some(controls) = &self.options.host_controls {
                    (controls.resume)().await?;
                }
                Ok(())
            }
            #[cfg(test)]
            Event::Barrier(done) => {
                let _ = done.send(());
                Ok(())
            }
            Event::Stop => Ok(()),
        }
    }

    async fn scan_requests(&mut self) -> Result<(), String> {
        let snapshot = self.peer.snapshot().await.map_err(|e| e.to_string())?;
        for request in snapshot.social.pending_requests {
            if self.closed.load(Ordering::SeqCst) {
                break;
            }
            if request.status != FriendRequestStatus::Pending
                || request.envelope.is_deleted()
                || request.expires_at.is_some_and(|at| at <= self.clock.now())
            {
                continue;
            }
            let key = (
                request.from.key.clone(),
                request.request_id.as_str().to_owned(),
            );
            if !self.requests.insert(key) {
                continue;
            }
            let policy = self
                .next_request
                .take()
                .or_else(|| self.persona.friend_request.clone().map(Policy::Config));
            let Some(policy) = policy else { continue };
            let from = request.from.key.clone();
            let id = request.request_id.clone();
            match policy {
                Policy::Ignore => self.answer(&from, &id, Decision::Ignore).await?,
                Policy::Config(policy) => match policy.answer {
                    CastPersonaAnswer::Never => {}
                    CastPersonaAnswer::Accept => self.answer(&from, &id, Decision::Accept).await?,
                    CastPersonaAnswer::Decline => {
                        self.answer(&from, &id, Decision::Decline).await?
                    }
                    CastPersonaAnswer::Delayed => {
                        let after = duration(
                            policy
                                .after
                                .as_deref()
                                .ok_or("delayed request needs a duration")?,
                        )?;
                        let decision =
                            match policy.decision.ok_or("delayed request needs a decision")? {
                                CastPersonaDecision::Accept => Decision::Accept,
                                CastPersonaDecision::Decline => Decision::Decline,
                            };
                        let timer = self.schedule(after, |timer| Event::Answer {
                            timer,
                            from,
                            id,
                            decision,
                        })?;
                        self.request_timers.insert(timer);
                    }
                },
            }
        }
        Ok(())
    }

    async fn answer(
        &self,
        from: &PeerKey,
        id: &RequestId,
        decision: Decision,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }
        match decision {
            Decision::Accept => self.peer.accept_request(from, id).await,
            Decision::Decline => self.peer.decline_request(from, id).await,
            Decision::Ignore => self.peer.ignore_request(from, id).await,
        }
        .map_err(|e| e.to_string())
    }

    async fn find_message(
        &self,
        thread: &str,
        id: &str,
    ) -> Result<Option<StoredChatMessage>, String> {
        let mut cursor = None;
        loop {
            let page = self
                .peer
                .chat()
                .messages(
                    thread,
                    OrderedPage::Before {
                        cursor: cursor.clone(),
                        limit: 100,
                    },
                )
                .await
                .map_err(|e| e.to_string())?;
            if let Some(message) = page.items.into_iter().find(|message| message.id == id) {
                return Ok(Some(message));
            }
            if page.next.is_none() || page.next == cursor {
                return Ok(None);
            }
            cursor = page.next;
        }
    }

    async fn send(&self, thread: &str, text: &str) -> Result<(), String> {
        if !self.closed.load(Ordering::SeqCst) {
            self.peer
                .chat()
                .send(thread, text)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    async fn react(&self, thread: &str, message: &str, reaction: &str) -> Result<(), String> {
        if !self.closed.load(Ordering::SeqCst) {
            self.peer
                .chat()
                .react(thread, message, reaction, true)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    async fn message(&mut self, thread: &str, id: &str) -> Result<(), String> {
        if !self.messages.insert(id.to_owned()) {
            return Ok(());
        }
        let Some(message) = self.find_message(thread, id).await? else {
            return Ok(());
        };
        if self.closed.load(Ordering::SeqCst) || message.author == self.local {
            return Ok(());
        }
        if message.text.starts_with('/') {
            return self.command(thread, &message.author, &message.text).await;
        }
        if let Some(trigger) = self
            .persona
            .chat
            .as_ref()
            .and_then(|chat| chat.triggers.as_ref())
            .and_then(|triggers| {
                triggers
                    .iter()
                    .find(|trigger| trigger_matches(trigger, &message.text))
            })
        {
            return if let Some(reply) = &trigger.reply {
                self.send(thread, reply).await
            } else if let Some(reaction) = &trigger.reaction {
                self.react(thread, id, reaction).await
            } else {
                Err("persona trigger has no response".into())
            };
        }
        if word_match(&message.text, "help") {
            let reply = self.command_text(&message.author, "/help", None).await?;
            return self.send(thread, &reply).await;
        }
        let Some(chat) = &self.chat else {
            return Ok(());
        };
        match chat.behavior {
            CastPersonaChatBehavior::NoReply => Ok(()),
            CastPersonaChatBehavior::Reply => {
                let reply = chat
                    .replies
                    .as_ref()
                    .and_then(|values| values.first())
                    .ok_or("persona has no replies")?;
                self.send(thread, reply).await
            }
            CastPersonaChatBehavior::Emoji => {
                let reaction = chat
                    .reactions
                    .as_ref()
                    .and_then(|values| values.first())
                    .ok_or("persona has no reactions")?;
                self.react(thread, id, reaction).await
            }
            CastPersonaChatBehavior::Cycle => {
                let replies = chat.replies.as_deref().unwrap_or_default();
                let reactions = chat.reactions.as_deref().unwrap_or_default();
                let count = replies.len() + reactions.len();
                if count == 0 {
                    return Err("persona cycle has no responses".into());
                }
                let index = self.cycle % count;
                self.cycle = self.cycle.wrapping_add(1);
                if index < replies.len() {
                    self.send(thread, &replies[index]).await
                } else {
                    self.react(thread, id, &reactions[index - replies.len()])
                        .await
                }
            }
        }
    }

    async fn app_action(
        &self,
        app: &str,
        action: &str,
        arguments: BTreeMap<String, String>,
    ) -> Result<(), String> {
        let handler = self
            .options
            .app_actions
            .get(app)
            .and_then(|actions| actions.get(action))
            .ok_or_else(|| format!("persona app action unavailable: {app}/{action}"))?;
        if !self.closed.load(Ordering::SeqCst) {
            handler(arguments).await?;
        }
        Ok(())
    }

    fn command_action(&self, name: &str) -> Option<AppAction> {
        let mut matches = self
            .options
            .app_actions
            .values()
            .filter_map(|actions| actions.get(name));
        let action = matches.next()?.clone();
        matches.next().is_none().then_some(action)
    }

    fn cancel_resume(&mut self) {
        if let Some(id) = self.resume_timer.take() {
            if let Some(timer) = self.timers.remove(&id) {
                timer.cancel();
            }
        }
    }

    fn reply(&self, text: &str) -> String {
        let prefix = self
            .persona
            .chat
            .as_ref()
            .and_then(|chat| chat.replies.as_ref())
            .and_then(|replies| replies.first())
            .map_or("okay", String::as_str);
        format!("{prefix} {text}")
    }

    fn mode(&self) -> &'static str {
        match self.chat.as_ref().map(|chat| chat.behavior) {
            Some(CastPersonaChatBehavior::Reply) => "reply",
            Some(CastPersonaChatBehavior::NoReply) => "noreply",
            Some(CastPersonaChatBehavior::Emoji) => "emoji",
            Some(CastPersonaChatBehavior::Cycle) => "cycle",
            None => "none",
        }
    }

    fn policy_name(policy: &CastPersonaFriendRequest) -> String {
        match policy.answer {
            CastPersonaAnswer::Accept => "accept".into(),
            CastPersonaAnswer::Decline => "decline".into(),
            CastPersonaAnswer::Never => "never".into(),
            CastPersonaAnswer::Delayed => format!(
                "delayed {} after {}",
                match policy.decision {
                    Some(CastPersonaDecision::Accept) => "accept",
                    Some(CastPersonaDecision::Decline) => "decline",
                    None => "unknown",
                },
                policy.after.as_deref().unwrap_or("unknown")
            ),
        }
    }

    fn next_policy_name(&self) -> String {
        match self.next_request.as_ref() {
            Some(Policy::Ignore) => "ignore".into(),
            Some(Policy::Config(policy)) => Self::policy_name(policy),
            None => self
                .persona
                .friend_request
                .as_ref()
                .map(Self::policy_name)
                .unwrap_or_else(|| "none".into()),
        }
    }

    /// runs an app host command here, through the host director, or on plain app knocks.
    async fn host_access(
        &self,
        author: &PeerKey,
        name: &str,
        args: &[&str],
        text: &str,
    ) -> Result<String, String> {
        let app = args[0];
        if let Some(reply) =
            access::host_access_command(&self.peer, &self.options.cast, text).await?
        {
            return Ok(reply);
        }
        // a cast name would route the command back into a persona, not to an app host.
        let cast_name = self
            .options
            .cast
            .read()
            .map_err(|error| error.to_string())?
            .values()
            .any(|member| member.name.eq_ignore_ascii_case(app));
        if let Some(director) = self.options.director.as_ref().filter(|_| !cast_name) {
            if let Some(reply) = director(author.clone(), app.into(), text.to_owned()).await? {
                return Ok(reply);
            }
        }
        let approve = name == "/approve-access";
        let role = match (name, args) {
            ("/approve-access", [_, _]) | ("/deny-access", [_, _]) => None,
            ("/approve-access", [_, _, role]) => match role.parse() {
                Ok(role) => Some(role),
                Err(_) => return Ok("i couldn't use that role.".into()),
            },
            ("/invite-link" | "/remove-member", _) => return Ok(format!("i don't manage {app}.")),
            _ => return Ok(format!("i couldn't use {name}.")),
        };
        access::answer_knocks(&self.peer, &self.options.cast, approve, app, args[1], role).await
    }

    /// a cast member by name, or a peer key.
    fn find_peer(&self, text: &str) -> Result<Option<PeerKey>, String> {
        let roster = self
            .options
            .cast
            .read()
            .map_err(|error| error.to_string())?;
        Ok(roster
            .values()
            .find(|member| member.name.eq_ignore_ascii_case(text))
            .map(|member| member.key.clone())
            .or_else(|| PeerKey::parse(text).ok()))
    }

    async fn command(&mut self, thread: &str, author: &PeerKey, text: &str) -> Result<(), String> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }
        let reply = self.command_text(author, text, Some(thread)).await?;
        if !reply.is_empty() {
            self.send(thread, &reply).await?;
        }
        Ok(())
    }

    async fn command_text(
        &mut self,
        author: &PeerKey,
        text: &str,
        thread: Option<&str>,
    ) -> Result<String, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(self.reply("i can't run commands while offline."));
        }
        let mut parts = text.split_whitespace();
        let name = parts.next().unwrap_or_default();
        let args: Vec<_> = parts.collect();
        let Some(commands) = self.chat.as_ref().and_then(|chat| chat.commands.as_ref()) else {
            return Ok(self.reply("i don't understand that command."));
        };
        let enabled = commands.enabled.clone();
        if !enabled.iter().any(|enabled| enabled == name) {
            return Ok(self.reply("i don't understand that command."));
        }
        if matches!(commands.scope, CastPersonaCommandScope::Owner)
            && !self.options.owners.contains(author)
        {
            let key = author.canonical_text().map_err(|error| error.to_string())?;
            return Ok(self.reply(&format!(
                "i can't verify who the admin is, so i won't run that command. your peer key is {key}; start the cast with OWNER=<your key> to allow it."
            )));
        }
        let confirmation = match name {
            "/accept-next" | "/decline-next" | "/ignore-next" if args.is_empty() => {
                self.next_request = Some(if name == "/ignore-next" {
                    Policy::Ignore
                } else {
                    Policy::Config(CastPersonaFriendRequest {
                        answer: if name == "/accept-next" {
                            CastPersonaAnswer::Accept
                        } else {
                            CastPersonaAnswer::Decline
                        },
                        decision: None,
                        after: None,
                    })
                });
                format!("i'll apply {} to the next friend request.", &name[1..])
            }
            "/delay" if args.len() == 1 => {
                if duration(args[0]).is_err() {
                    return Ok(self.reply("i couldn't use that delay."));
                }
                let current = self
                    .next_request
                    .clone()
                    .or_else(|| self.persona.friend_request.clone().map(Policy::Config));
                let decision = match current {
                    Some(Policy::Config(policy)) => match policy.answer {
                        CastPersonaAnswer::Accept => Some(CastPersonaDecision::Accept),
                        CastPersonaAnswer::Decline => Some(CastPersonaDecision::Decline),
                        CastPersonaAnswer::Delayed => policy.decision,
                        CastPersonaAnswer::Never => None,
                    },
                    _ => None,
                };
                let Some(decision) = decision else {
                    return Ok(
                        self.reply("i need an accept or decline answer before i can delay it.")
                    );
                };
                self.next_request = Some(Policy::Config(CastPersonaFriendRequest {
                    answer: CastPersonaAnswer::Delayed,
                    decision: Some(decision),
                    after: Some(args[0].to_owned()),
                }));
                format!(
                    "i'll wait {} before answering the next friend request.",
                    args[0]
                )
            }
            "/status" if !args.is_empty() => {
                let status = text[name.len()..].trim();
                let patch = ProfilePatch {
                    status: Some(Some(serde_json::json!({ "text": status }))),
                    ..Default::default()
                };
                self.peer
                    .profile_update(patch)
                    .await
                    .map_err(|e| e.to_string())?;
                "i updated my status.".into()
            }
            "/mode" if args.len() == 1 => {
                let behavior = match args[0] {
                    "reply" => CastPersonaChatBehavior::Reply,
                    "noreply" => CastPersonaChatBehavior::NoReply,
                    "emoji" => CastPersonaChatBehavior::Emoji,
                    "cycle" => CastPersonaChatBehavior::Cycle,
                    _ => return Ok(self.reply("i couldn't use that chat mode.")),
                };
                let Some(chat) = self.chat.as_mut() else {
                    return Err("persona has no chat".into());
                };
                let replies = chat.replies.as_ref().is_some_and(|v| !v.is_empty());
                let reactions = chat.reactions.as_ref().is_some_and(|v| !v.is_empty());
                if (behavior == CastPersonaChatBehavior::Reply && !replies)
                    || (behavior == CastPersonaChatBehavior::Emoji && !reactions)
                    || (behavior == CastPersonaChatBehavior::Cycle && !replies && !reactions)
                {
                    return Ok(self.reply("i don't have responses for that chat mode."));
                }
                chat.behavior = behavior;
                format!("i switched to {}.", args[0])
            }
            "/help" if args.is_empty() => format!("i understand: {}.", enabled.join(", ")),
            "/reset" if args.is_empty() => {
                self.chat = self.persona.chat.clone();
                self.next_request = None;
                self.cycle = 0;
                for id in self.request_timers.drain() {
                    if let Some(timer) = self.timers.remove(&id) {
                        timer.cancel();
                    }
                }
                self.requests.clear();
                let _ = self.tx.send(Event::Requests);
                "i'm back to my persona.".into()
            }
            "/offline" if args.len() == 1 => {
                let Ok(after) = duration(args[0]) else {
                    return Ok(self.reply("i couldn't use that offline duration."));
                };
                let Some(controls) = &self.options.host_controls else {
                    return Ok(self.reply("my host can't pause me."));
                };
                let pause = controls.pause.clone();
                let at = self
                    .clock
                    .now()
                    .get()
                    .checked_add(after)
                    .ok_or("persona timer overflow")?;
                UnixMillis::new(at).map_err(str::to_owned)?;
                let reply = self.reply(&format!("i'll be offline for {}.", args[0]));
                if let Some(thread) = thread {
                    self.send(thread, &reply).await?;
                }
                if self.closed.load(Ordering::SeqCst) {
                    return Ok(String::new());
                }
                self.cancel_resume();
                let timer = self.schedule(after, |timer| Event::Resume { timer })?;
                if let Err(error) = pause().await {
                    if let Some(cancel) = self.timers.remove(&timer) {
                        cancel.cancel();
                    }
                    return Err(error);
                }
                self.resume_timer = Some(timer);
                return Ok(if thread.is_some() {
                    String::new()
                } else {
                    reply
                });
            }
            "/online" if args.is_empty() => {
                let Some(controls) = &self.options.host_controls else {
                    return Ok(self.reply("my host can't bring me online."));
                };
                let resume = controls.resume.clone();
                self.cancel_resume();
                resume().await?;
                "i'm back online.".into()
            }
            "/paint" if !args.is_empty() => {
                let Some(action) = self.command_action("paint") else {
                    return Ok(self.reply("painting is not available yet."));
                };
                let name = text["/paint".len()..].trim().to_owned();
                action(BTreeMap::from([("name".to_owned(), name)])).await?;
                "i painted the wall.".into()
            }
            "/share-wall" if args.len() <= 1 => {
                if let Some(action) = args
                    .is_empty()
                    .then(|| self.command_action("share"))
                    .flatten()
                {
                    action(BTreeMap::new()).await?;
                    "i shared the wall.".into()
                } else {
                    let Some(director) = &self.options.director else {
                        return Ok(self.reply("sharing is not available yet."));
                    };
                    director(author.clone(), "necropolis".into(), text.to_owned())
                        .await?
                        .unwrap_or_else(|| "sharing is not available yet.".into())
                }
            }
            "/link-device" | "/remove-device" | "/devices" => {
                let Some(director) = &self.options.director else {
                    return Ok(self.reply("device management is not available yet."));
                };
                director(author.clone(), "necropolis".into(), text.to_owned())
                    .await?
                    .unwrap_or_else(|| "device management is not available yet.".into())
            }
            "/redeem-invite" | "/ask-access" => match (name, args.as_slice()) {
                ("/redeem-invite", [authority, app, code]) => {
                    let Ok(authority) = PeerKey::parse(authority) else {
                        return Ok(self.reply("i couldn't use that invite."));
                    };
                    match self
                        .peer
                        .invites()
                        .redeem(InviteInput::new(authority, (*app).into(), (*code).into()))
                        .await
                    {
                        Ok(InviteResult::Joined { .. }) => "i joined the app.",
                        _ => "i couldn't redeem that invite.",
                    }
                }
                ("/ask-access", [authority, app]) => {
                    let Ok(authority) = PeerKey::parse(authority) else {
                        return Ok(self.reply("i couldn't find that app host."));
                    };
                    let scope = KnockScope::Resource {
                        resource_id: (*app).into(),
                        requested_role: None,
                    };
                    match self
                        .peer
                        .access()
                        .knock_for_app(app, &authority, scope, String::new())
                        .await
                    {
                        Ok(_) => "i asked for app access.",
                        Err(_) => "i couldn't ask for app access.",
                    }
                }
                _ => return Ok(self.reply(&format!("i couldn't use {name}."))),
            }
            .into(),
            "/who" if args.is_empty() => {
                let roster = self
                    .options
                    .cast
                    .read()
                    .map_err(|error| error.to_string())?;
                if roster.is_empty() {
                    return Ok(self.reply("cast information is not available."));
                }
                let members = roster
                    .values()
                    .map(|member| {
                        let mode = if member.key == self.local {
                            self.mode().to_owned()
                        } else {
                            match member.persona.chat.as_ref().map(|chat| chat.behavior) {
                                Some(CastPersonaChatBehavior::Reply) => "reply",
                                Some(CastPersonaChatBehavior::NoReply) => "noreply",
                                Some(CastPersonaChatBehavior::Emoji) => "emoji",
                                Some(CastPersonaChatBehavior::Cycle) => "cycle",
                                None => "none",
                            }
                            .to_owned()
                        };
                        let policy = member
                            .persona
                            .friend_request
                            .as_ref()
                            .map(Self::policy_name)
                            .unwrap_or_else(|| "none".into());
                        format!("{} (mode {mode}, friend requests {policy})", member.name)
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                format!("cast: {members}.")
            }
            "/requests" if args.is_empty() => {
                let snapshot = self
                    .peer
                    .snapshot()
                    .await
                    .map_err(|error| error.to_string())?;
                let mut pending = Vec::new();
                for request in snapshot
                    .social
                    .pending_requests
                    .into_iter()
                    .filter(|request| {
                        request.body.status == FriendRequestStatus::Pending
                            && !request.envelope.is_deleted()
                            && request
                                .body
                                .expires_at
                                .is_none_or(|at| at > self.clock.now())
                    })
                {
                    let name = match request.body.from.card.and_then(|card| card.display_name) {
                        Some(name) => name,
                        None => request
                            .body
                            .from
                            .key
                            .canonical_text()
                            .map_err(|error| error.to_string())?,
                    };
                    pending.push(name);
                }
                if pending.is_empty() {
                    "there are no pending friend requests.".into()
                } else {
                    format!("pending friend requests: {}.", pending.join(", "))
                }
            }
            "/approve" | "/decline" if args.len() == 1 => {
                let snapshot = self
                    .peer
                    .snapshot()
                    .await
                    .map_err(|error| error.to_string())?;
                let pending = snapshot
                    .social
                    .pending_requests
                    .into_iter()
                    .filter(|request| {
                        request.body.status == FriendRequestStatus::Pending
                            && !request.envelope.is_deleted()
                            && request
                                .body
                                .expires_at
                                .is_none_or(|at| at > self.clock.now())
                    })
                    .filter(|request| {
                        args[0].eq_ignore_ascii_case("all")
                            || request
                                .body
                                .from
                                .card
                                .as_ref()
                                .and_then(|card| card.display_name.as_deref())
                                .is_some_and(|name| name.eq_ignore_ascii_case(args[0]))
                    })
                    .map(|request| (request.body.from.key, request.body.request_id))
                    .collect::<Vec<_>>();
                if pending.is_empty() {
                    return Ok(self.reply("i don't have a matching pending friend request."));
                }
                for (from, id) in &pending {
                    if name == "/approve" {
                        self.peer
                            .accept_request(from, id)
                            .await
                            .map_err(|e| e.to_string())?;
                    } else {
                        self.peer
                            .decline_request(from, id)
                            .await
                            .map_err(|e| e.to_string())?;
                    }
                }
                format!(
                    "i {} {} friend request{}.",
                    if name == "/approve" {
                        "approved"
                    } else {
                        "declined"
                    },
                    pending.len(),
                    if pending.len() == 1 { "" } else { "s" }
                )
            }
            "/send-request" if args.len() == 1 => {
                let Some(target) = self.find_peer(args[0])? else {
                    return Ok(self.reply("i couldn't find that cast member or peer key."));
                };
                self.peer
                    .add_friend(target.clone(), None)
                    .await
                    .map_err(|error| error.to_string())?;
                format!(
                    "i sent a friend request to {}.",
                    target.canonical_text().map_err(|error| error.to_string())?
                )
            }
            "/unfriend" | "/block"
                if args.len() == 1 || (name == "/unfriend" && args.get(1) == Some(&"keep")) =>
            {
                let Some(target) = self.find_peer(args[0])? else {
                    return Ok(self.reply("i couldn't find that cast member or peer key."));
                };
                let done = if name == "/block" {
                    self.peer.block(&target).await
                } else {
                    self.peer.remove_friend(&target, args.len() == 1).await
                };
                done.map_err(|error| error.to_string())?;
                format!(
                    "i {} {}.",
                    if name == "/block" {
                        "blocked"
                    } else {
                        "unfriended"
                    },
                    args[0]
                )
            }
            "/approve-access" | "/deny-access" | "/invite-link" | "/remove-member"
                if !args.is_empty() =>
            {
                self.host_access(author, name, &args, text).await?
            }
            "/leave-app" if args.len() == 2 => {
                let Ok(authority) = PeerKey::parse(args[0]) else {
                    return Ok(self.reply("i couldn't find that app host."));
                };
                match self.peer.leave_app(&authority, args[1]).await {
                    Ok(()) => format!("i left {}.", args[1]),
                    Err(_) => format!("i couldn't leave {}.", args[1]),
                }
            }
            "/state" if args.is_empty() => {
                let snapshot = self
                    .peer
                    .snapshot()
                    .await
                    .map_err(|error| error.to_string())?;
                let incoming = snapshot
                    .social
                    .pending_requests
                    .iter()
                    .filter(|request| {
                        request.body.status == FriendRequestStatus::Pending
                            && !request.envelope.is_deleted()
                            && request
                                .body
                                .expires_at
                                .is_none_or(|at| at > self.clock.now())
                    })
                    .count();
                let outgoing = snapshot
                    .social
                    .outbound_requests
                    .iter()
                    .filter(|request| request.body.status == FriendRequestStatus::Pending)
                    .count();
                format!(
                    "state: mode {}, next answer {}, pending incoming {incoming}, outgoing {outgoing}, {}.",
                    self.mode(),
                    self.next_policy_name(),
                    access::access_state(&snapshot)
                )
            }
            "/cast" if args.len() >= 2 => {
                let target = args[0];
                let command = args[1..].join(" ");
                let command = if command.starts_with('/') {
                    command
                } else {
                    format!("/{command}")
                };
                let target = {
                    let roster = self
                        .options
                        .cast
                        .read()
                        .map_err(|error| error.to_string())?;
                    let Some(member) = roster
                        .values()
                        .find(|member| member.name.eq_ignore_ascii_case(target))
                    else {
                        return Ok(self.reply("i don't know that cast member."));
                    };
                    member.name.clone()
                };
                let Some(director) = &self.options.director else {
                    return Ok(self.reply("my host can't route cast commands."));
                };
                let result = director(author.clone(), target.clone(), command).await?;
                match result {
                    Some(result) => format!("{target} says: {result}"),
                    None => format!("i can't reach {target} right now."),
                }
            }
            _ => return Ok(self.reply(&format!("i couldn't use {name}."))),
        };
        Ok(self.reply(&confirmation))
    }
}
