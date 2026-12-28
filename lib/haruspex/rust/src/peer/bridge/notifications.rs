use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    inbox::read_model::{
        InboxCommandError, InboxEntryState, InboxFilter, InboxListOptions, InboxResult,
        NotificationContext, NotificationPolicy, PeerEventListener,
    },
    peer::{
        bootstrap::{Bootstrap, BootstrapState},
        Cancel, InboxUndo, PeerCore,
    },
};

use super::{json_value, params, wire::notifications::BridgeUndoToken, BridgeError};

pub(super) fn follow_bootstrap(
    bootstrap: &Bootstrap,
    hook: PeerEventListener,
) -> Result<Cancel, BridgeError> {
    struct Forward(Option<Cancel>);
    impl Drop for Forward {
        fn drop(&mut self) {
            if let Some(cancel) = &self.0 {
                cancel.cancel();
            }
        }
    }
    let runtime =
        tokio::runtime::Handle::try_current().map_err(|error| BridgeError::new("failed", error))?;
    let active = Arc::new(AtomicBool::new(true));
    let listening = active.clone();
    let hook: PeerEventListener = Arc::new(move |event| {
        if listening.load(Ordering::Relaxed) {
            hook(event);
        }
    });
    let mut states = bootstrap.subscribe();
    let attach = move |state: &BootstrapState| {
        Forward(match state {
            BootstrapState::Ready { peer } => Some(peer.subscribe_events(hook.clone())),
            _ => None,
        })
    };
    let mut forward = attach(&states.borrow_and_update());
    let task = runtime.spawn(async move {
        while states.changed().await.is_ok() {
            drop(forward);
            forward = attach(&states.borrow_and_update());
        }
    });
    Ok(Cancel::new(move || {
        active.store(false, Ordering::Relaxed);
        task.abort();
    }))
}

fn command_error(error: InboxCommandError) -> BridgeError {
    let code = match error {
        InboxCommandError::NotFound => "not_found",
        InboxCommandError::InvalidState => "invalid_state",
        InboxCommandError::InvalidAction => "invalid_action",
        InboxCommandError::InvalidPolicy => "invalid_policy",
        InboxCommandError::UndoExpired => "undo_expired",
        InboxCommandError::Failed => "failed",
    };
    BridgeError::new(code, error)
}

pub(super) fn result(value: InboxResult) -> Result<Value, BridgeError> {
    json_value(value.map_err(command_error)?)
}

pub(super) async fn list(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    let options: InboxListOptions = if input.is_null() {
        Default::default()
    } else {
        params(input)?
    };
    json_value(core.inbox().list(options).await?)
}

pub(super) async fn act(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        id: String,
        action: String,
    }
    let Input { id, action } = params(input)?;
    result(core.inbox().act(&id, &action).await)
}

pub(super) async fn set_state(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        id: String,
        state: Value,
    }
    let Input { id, state } = params(input)?;
    let state: InboxEntryState = serde_json::from_value(state)
        .map_err(|_| command_error(InboxCommandError::InvalidState))?;
    result(core.inbox().set_state(&id, state).await)
}

pub(super) async fn notifications(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.notifications().list(None).await?)
}

pub(super) async fn mark_read(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        entry_id: String,
    }
    let Input { entry_id } = params(input)?;
    result(core.notifications().mark_read(&entry_id).await)
}

pub(super) async fn mark_all_read(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize, Default)]
    struct Input {
        #[serde(default)]
        filter: InboxFilter,
    }
    let Input { filter } = if input.is_null() {
        Input::default()
    } else {
        params(input)?
    };
    result(core.notifications().mark_all_read(filter).await)
}

pub(super) async fn policy(core: &PeerCore) -> Result<Value, BridgeError> {
    json_value(core.notifications().policy().await?)
}

pub(super) async fn set_policy(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        policy: Value,
    }
    let Input { policy } = params(input)?;
    let policy: NotificationPolicy = serde_json::from_value(policy)
        .map_err(|_| command_error(InboxCommandError::InvalidPolicy))?;
    result(core.notifications().set_policy(policy).await)
}

pub(super) async fn set_context(core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
    #[derive(Deserialize)]
    struct Input {
        context: NotificationContext,
    }
    let Input { context } = params(input)?;
    core.notifications().set_context(context).await?;
    Ok(json!({ "ok": true }))
}

#[derive(Default)]
pub(super) struct UndoTokens(Mutex<VecDeque<PendingUndo>>);

struct PendingUndo {
    token: String,
    undo: InboxUndo,
}

impl UndoTokens {
    pub(super) fn handles(method: &str) -> bool {
        matches!(method, "inbox_dismiss_all" | "inbox_undo")
    }

    pub(super) async fn dismiss_all(
        &self,
        core: &PeerCore,
        input: Value,
    ) -> Result<Value, BridgeError> {
        #[derive(Deserialize, Default)]
        struct Input {
            #[serde(default)]
            filter: InboxFilter,
        }
        let Input { filter } = if input.is_null() {
            Input::default()
        } else {
            params(input)?
        };
        let undo = core
            .inbox()
            .dismiss_all(filter)
            .await
            .map_err(command_error)?;
        let token = uuid::Uuid::new_v4().to_string();
        let undo_ms = undo.undo_ms;
        let mut pending = self.0.lock().unwrap();
        pending.retain(|entry| entry.undo.available_on(core));
        // bound abandoned handles even during a burst of requests inside the undo window.
        if pending.len() == 128 {
            pending.pop_front();
        }
        pending.push_back(PendingUndo {
            token: token.clone(),
            undo,
        });
        json_value(BridgeUndoToken::new(token, undo_ms))
    }

    pub(super) async fn undo(&self, core: &PeerCore, input: Value) -> Result<Value, BridgeError> {
        #[derive(Deserialize)]
        struct Input {
            token: String,
        }
        let Input { token } = params(input)?;
        let undo = {
            let mut pending = self.0.lock().unwrap();
            pending.retain(|entry| entry.undo.available_on(core));
            pending
                .iter()
                .position(|entry| entry.token == token)
                .and_then(|index| pending.remove(index))
                .ok_or_else(|| command_error(InboxCommandError::UndoExpired))?
                .undo
        };
        result(undo.undo().await)
    }
}
