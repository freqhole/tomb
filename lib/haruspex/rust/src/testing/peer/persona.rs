//! deterministic cast behavior over the peer facade and host-supplied actions.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use tokio::{sync::mpsc, task::JoinHandle};

use crate::{
    identity::PeerKey,
    peer::{
        bootstrap::{iroh::CastSeed, BootstrapError},
        Cancel, ChatEvent, Clock, IdSource, PeerCore, PeerEvent, ProfilePatch, StoredChatMessage,
    },
    social::{FriendRequestStatus, OrderedPage, RequestId, UnixMillis},
};

use super::{
    CastPersona, CastPersonaAnswer, CastPersonaChat, CastPersonaChatBehavior,
    CastPersonaCommandScope, CastPersonaDecision, CastPersonaFriendRequest,
};

#[cfg(test)]
#[path = "persona_tests.rs"]
mod tests;

pub type ActionFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
pub type AppAction = Arc<dyn Fn(BTreeMap<String, String>) -> ActionFuture + Send + Sync>;
pub type HostAction = Arc<dyn Fn() -> ActionFuture + Send + Sync>;

pub struct HostControls {
    pub pause: HostAction,
    pub resume: HostAction,
}

#[derive(Default)]
pub struct PersonaOptions {
    pub owner: Option<PeerKey>,
    pub app_actions: BTreeMap<String, BTreeMap<String, AppAction>>,
    pub host_controls: Option<HostControls>,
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
                tracing::error!("persona action failed: {error}");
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
    crate::peer::parse_duration(value)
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

    // needs: peer.chat.react
    async fn react_or_send(&self, thread: &str, reaction: &str) -> Result<(), String> {
        self.send(thread, reaction).await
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
                    .find(|trigger| trigger.phrase == message.text)
            })
        {
            return if let Some(reply) = &trigger.reply {
                self.send(thread, reply).await
            } else if let Some(reaction) = &trigger.reaction {
                self.react_or_send(thread, reaction).await
            } else {
                Err("persona trigger has no response".into())
            };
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
                self.react_or_send(thread, reaction).await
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
                    self.react_or_send(thread, &reactions[index - replies.len()])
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

    async fn command(&mut self, thread: &str, author: &PeerKey, text: &str) -> Result<(), String> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut parts = text.split_whitespace();
        let name = parts.next().unwrap_or_default();
        let args: Vec<_> = parts.collect();
        let Some(commands) = self.chat.as_ref().and_then(|chat| chat.commands.as_ref()) else {
            return self
                .send(thread, &self.reply("i don't understand that command."))
                .await;
        };
        if !commands.enabled.iter().any(|enabled| enabled == name) {
            return self
                .send(thread, &self.reply("i don't understand that command."))
                .await;
        }
        if matches!(commands.scope, CastPersonaCommandScope::Owner)
            && self.options.owner.as_ref() != Some(author)
        {
            return self
                .send(
                    thread,
                    &self.reply("i can't verify who owns me, so i won't run that command."),
                )
                .await;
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
                    return self
                        .send(thread, &self.reply("i couldn't use that delay."))
                        .await;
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
                    return self
                        .send(
                            thread,
                            &self
                                .reply("i need an accept or decline answer before i can delay it."),
                        )
                        .await;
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
                    _ => {
                        return self
                            .send(thread, &self.reply("i couldn't use that chat mode."))
                            .await
                    }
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
                    return self
                        .send(
                            thread,
                            &self.reply("i don't have responses for that chat mode."),
                        )
                        .await;
                }
                chat.behavior = behavior;
                format!("i switched to {}.", args[0])
            }
            "/help" if args.is_empty() => format!("i understand: {}.", commands.enabled.join(", ")),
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
                    return self
                        .send(thread, &self.reply("i couldn't use that offline duration."))
                        .await;
                };
                let Some(controls) = &self.options.host_controls else {
                    return self
                        .send(thread, &self.reply("my host can't pause me."))
                        .await;
                };
                let pause = controls.pause.clone();
                let at = self
                    .clock
                    .now()
                    .get()
                    .checked_add(after)
                    .ok_or("persona timer overflow")?;
                UnixMillis::new(at).map_err(str::to_owned)?;
                self.send(
                    thread,
                    &self.reply(&format!("i'll be offline for {}.", args[0])),
                )
                .await?;
                if self.closed.load(Ordering::SeqCst) {
                    return Ok(());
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
                return Ok(());
            }
            "/online" if args.is_empty() => {
                let Some(controls) = &self.options.host_controls else {
                    return self
                        .send(thread, &self.reply("my host can't bring me online."))
                        .await;
                };
                let resume = controls.resume.clone();
                self.cancel_resume();
                resume().await?;
                "i'm back online.".into()
            }
            "/paint" if !args.is_empty() => {
                let Some(action) = self.command_action("paint") else {
                    return self
                        .send(thread, &self.reply("i can't use that paint action."))
                        .await;
                };
                let name = text["/paint".len()..].trim().to_owned();
                action(BTreeMap::from([("name".to_owned(), name)])).await?;
                "i painted the wall.".into()
            }
            "/share-wall" if args.is_empty() => {
                let Some(action) = self.command_action("share") else {
                    return self
                        .send(thread, &self.reply("i can't share the wall that way."))
                        .await;
                };
                action(BTreeMap::new()).await?;
                "i shared the wall.".into()
            }
            _ => {
                return self
                    .send(thread, &self.reply("i couldn't use that command."))
                    .await
            }
        };
        self.send(thread, &self.reply(&confirmation)).await
    }
}
