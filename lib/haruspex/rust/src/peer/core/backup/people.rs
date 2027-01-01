//! saved friends and joined apps that wait, after a restore, for their own counterpart to confirm
//! them. the rows live in one versioned local-only record, apart from friend edges and
//! joined-app rows, and grant nothing. a friend's verified friend-status `yes` or an app host's
//! `granted` reply to the access check promotes only that row; `no` drops it, silence keeps it
//! waiting, and a local removal or block drops it for good. the twin of the typescript `people.ts`.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{
    friend::FriendStatus,
    identity::PeerKey,
    record::RecordLimits,
    social::{OpaqueSocialRecord, RecordId, SocialError, SocialStoreError, SocialTransaction},
};

use super::super::{
    access::{
        joined_apps::{self, JoinedApp},
        AppAccessStatus,
    },
    chat::discard_queued,
    timers::Timer,
    Context, PeerError,
};
use super::OpenedBackup;

const KIND: &str = "restore_people";
const ID: &str = "local";
const VERSION: u32 = 1;
const LIMITS: RecordLimits = RecordLimits::new(2_000_000, 8);
const MAX_FRIENDS: usize = 5000;
const MAX_APPS: usize = 1000;
const MAX_APP_CHARS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum RowState {
    Waiting,
    Dropped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FriendRow {
    peer: PeerKey,
    state: RowState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AppRow {
    authority: PeerKey,
    app: String,
    joined_at: crate::social::UnixMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    state: RowState,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct People {
    friends: Vec<FriendRow>,
    apps: Vec<AppRow>,
}

/// the saved friends and joined apps still waiting for their own confirmation; shown as waiting,
/// never as friends or joined apps.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, zod_gen_derive::ZodSchema)]
pub struct WaitingPeople {
    pub friends: Vec<PeerKey>,
    pub apps: Vec<JoinedApp>,
}

fn text(key: &PeerKey) -> String {
    key.canonical_text().unwrap_or_default()
}

fn chars(value: &str) -> bool {
    (1..=MAX_APP_CHARS).contains(&value.chars().count())
}

impl People {
    fn valid(&self) -> bool {
        let friends: Vec<String> = self.friends.iter().map(|row| text(&row.peer)).collect();
        let apps: Vec<(String, &str)> = (self.apps.iter())
            .map(|row| (text(&row.authority), row.app.as_str()))
            .collect();
        self.friends.len() <= MAX_FRIENDS
            && self.apps.len() <= MAX_APPS
            && friends.windows(2).all(|pair| pair[0] < pair[1])
            && apps.windows(2).all(|pair| pair[0] < pair[1])
            && self
                .apps
                .iter()
                .all(|row| chars(&row.app) && row.title.as_deref().is_none_or(chars))
    }

    fn sort(&mut self) {
        self.friends.sort_by_key(|row| text(&row.peer));
        self.apps
            .sort_by(|a, b| (text(&a.authority), &a.app).cmp(&(text(&b.authority), &b.app)));
    }

    fn waiting(&self) -> WaitingPeople {
        WaitingPeople {
            friends: (self.friends.iter())
                .filter(|row| row.state == RowState::Waiting)
                .map(|row| row.peer.clone())
                .collect(),
            apps: (self.apps.iter())
                .filter(|row| row.state == RowState::Waiting)
                .map(|row| JoinedApp {
                    authority: row.authority.clone(),
                    app: row.app.clone(),
                    joined_at: row.joined_at,
                    title: row.title.clone(),
                })
                .collect(),
        }
    }

    /// moves one waiting friend row to `to`, or removes it with `None`; false if none waited.
    fn settle_friend(&mut self, peer: &PeerKey, to: Option<RowState>) -> bool {
        let Some(index) = (self.friends.iter())
            .position(|row| &row.peer == peer && row.state == RowState::Waiting)
        else {
            return false;
        };
        match to {
            Some(state) => self.friends[index].state = state,
            None => drop(self.friends.remove(index)),
        }
        true
    }

    fn settle_app(&mut self, authority: &PeerKey, app: &str, to: Option<RowState>) -> bool {
        let Some(index) = self.apps.iter().position(|row| {
            &row.authority == authority && row.app == app && row.state == RowState::Waiting
        }) else {
            return false;
        };
        match to {
            Some(state) => self.apps[index].state = state,
            None => drop(self.apps.remove(index)),
        }
        true
    }
}

async fn load(tx: &mut dyn SocialTransaction) -> Result<(Option<u64>, People), PeerError> {
    let id = RecordId::new(ID).map_err(PeerError::Invalid)?;
    let Some(row) = tx.load_opaque(KIND, &id, LIMITS).await? else {
        return Ok((None, People::default()));
    };
    if row.deleted_at.is_some() {
        return Ok((Some(row.revision), People::default()));
    }
    let people = (row.v == VERSION)
        .then(|| serde_json::from_value::<People>(row.value).ok())
        .flatten()
        .filter(People::valid)
        .ok_or(PeerError::Invalid("unreadable restore people record"))?;
    Ok((Some(row.revision), people))
}

/// the waiting rows inside the caller's transaction, for a backup file or copy.
pub(super) async fn waiting_in(tx: &mut dyn SocialTransaction) -> Result<WaitingPeople, PeerError> {
    Ok(load(tx).await?.1.waiting())
}

impl Context {
    async fn read_people(&self) -> Result<People, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = load(tx.as_mut()).await;
        tx.rollback_checked().await?;
        Ok(result?.1)
    }

    /// applies `change` with compare/exchange, retrying a busy store; false when nothing changed.
    async fn update_people(
        &self,
        mut change: impl FnMut(&mut People) -> bool,
    ) -> Result<bool, PeerError> {
        let id = RecordId::new(ID).map_err(PeerError::Invalid)?;
        for _ in 0..16 {
            let mut tx = self.options.store.begin().await?;
            let result = async {
                let (revision, mut people) = load(tx.as_mut()).await?;
                if !change(&mut people) {
                    return Ok(false);
                }
                people.sort();
                if !people.valid() {
                    return Err(PeerError::Invalid("too many restored people"));
                }
                let now = self.options.clock.now().get();
                let row = OpaqueSocialRecord::new(
                    KIND.into(),
                    id.clone(),
                    revision.map_or(0, |revision| revision + 1),
                    now,
                    None,
                    VERSION,
                    serde_json::to_value(&people)?,
                )
                .map_err(PeerError::Invalid)?;
                tx.compare_exchange_opaque(KIND, &id, revision, row, LIMITS)
                    .await?;
                Ok(true)
            }
            .await;
            let outcome = match result {
                Ok(true) => tx.commit().await.map(|()| true).map_err(PeerError::from),
                otherwise => {
                    tx.rollback_checked().await?;
                    otherwise
                }
            };
            if !matches!(
                outcome,
                Err(PeerError::Social(SocialError::Store(
                    SocialStoreError::Conflict { .. }
                )))
            ) {
                return outcome;
            }
        }
        Err(PeerError::Invalid("restore people store remained busy"))
    }

    /// keeps a restored file's friends and apps as waiting rows, skipping live friends and joined
    /// apps; a peer this identity blocked or removed is dropped, and a dropped row stays dropped.
    pub(super) async fn import_people(&self, opened: &OpenedBackup) -> Result<(), PeerError> {
        let saved: Vec<&PeerKey> = opened.saved_friends().collect();
        let snapshot = self.read(self.scope(saved.iter().copied())).await?;
        let joined = joined_apps::list(self.options.store.as_ref()).await?;
        let edge = |peer: &PeerKey| {
            (snapshot.edges.iter())
                .filter(|edge| edge.peer_key.as_ref() == Some(peer))
                .map(|edge| {
                    edge.deleted_at.is_none()
                        && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
                })
                .reduce(|live, other| live || other)
        };
        let mut dropped = Vec::new();
        let changed = self
            .update_people(|people| {
                let mut changed = false;
                dropped.clear();
                for peer in &saved {
                    let state = match edge(peer) {
                        Some(true) => continue,
                        Some(false) => RowState::Dropped,
                        None => RowState::Waiting,
                    };
                    match people.friends.iter_mut().find(|row| &row.peer == *peer) {
                        Some(row) if row.state == RowState::Dropped || row.state == state => {}
                        Some(row) => {
                            row.state = state;
                            if state == RowState::Dropped {
                                dropped.push((*peer).clone());
                            }
                            changed = true;
                        }
                        None => {
                            people.friends.push(FriendRow {
                                peer: (*peer).clone(),
                                state,
                            });
                            changed = true;
                        }
                    }
                }
                for app in opened.saved_apps() {
                    if (joined.iter())
                        .any(|held| held.authority == app.authority && held.app == app.app)
                        || (people.apps.iter())
                            .any(|row| row.authority == app.authority && row.app == app.app)
                    {
                        continue;
                    }
                    people.apps.push(AppRow {
                        authority: app.authority,
                        app: app.app,
                        joined_at: app.joined_at,
                        title: app.title,
                        state: RowState::Waiting,
                    });
                    changed = true;
                }
                changed
            })
            .await?;
        for peer in &dropped {
            discard_queued(self, peer).await?;
        }
        if changed {
            self.changed();
        }
        Ok(())
    }

    /// a local removal or block drops a waiting friend for good, discarding what was queued for
    /// them; false if none waited.
    pub(in crate::peer::core) async fn drop_waiting_friend(
        &self,
        peer: &PeerKey,
    ) -> Result<bool, PeerError> {
        let dropped = self
            .update_people(|people| people.settle_friend(peer, Some(RowState::Dropped)))
            .await?;
        if dropped {
            discard_queued(self, peer).await?;
        }
        Ok(dropped)
    }

    /// a local removal of a waiting app drops it for good.
    pub(in crate::peer::core) async fn drop_waiting_app(
        &self,
        authority: &PeerKey,
        app: &str,
    ) -> Result<bool, PeerError> {
        self.update_people(|people| people.settle_app(authority, app, Some(RowState::Dropped)))
            .await
    }

    /// asks `target` about its own waiting rows: the friend-status query for a friend row, the
    /// app host's access check for each app row. only `target`'s verified answer settles its rows.
    pub(in crate::peer::core) async fn reconcile_people(
        self: &Arc<Self>,
        target: &PeerKey,
    ) -> Result<(), PeerError> {
        let people = self.read_people().await?;
        let waiting = people.waiting();
        let mut changed = false;
        if waiting.friends.contains(target) {
            changed |= self.reconcile_friend(target).await?;
        }
        for app in waiting.apps.iter().filter(|app| &app.authority == target) {
            let to = match self.check_app_access(target, &app.app, false).await? {
                AppAccessStatus::Unconfirmed => continue,
                AppAccessStatus::NoAccess => Some(RowState::Dropped),
                AppAccessStatus::Granted => None,
            };
            if self
                .update_people(|people| people.settle_app(target, &app.app, to))
                .await?
            {
                if to.is_none() {
                    joined_apps::accept(self, target, &app.app).await?;
                }
                changed = true;
            }
        }
        if changed {
            self.changed();
        }
        Ok(())
    }

    async fn reconcile_friend(self: &Arc<Self>, target: &PeerKey) -> Result<bool, PeerError> {
        let snapshot = self.read(self.scope([target])).await?;
        let known = (snapshot.edges.iter())
            .filter(|edge| edge.peer_key.as_ref() == Some(target))
            .map(|edge| {
                edge.deleted_at.is_none()
                    && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
            })
            .reduce(|live, other| live || other);
        let to = match known {
            Some(true) => None,
            Some(false) => Some(RowState::Dropped),
            None => match self.check_restored_friend(target).await? {
                None => return Ok(false),
                Some(false) => Some(RowState::Dropped),
                Some(true) => None,
            },
        };
        // settle first, so a removal or block that landed meanwhile keeps the row dropped.
        if !self
            .update_people(|people| people.settle_friend(target, to))
            .await?
        {
            return Ok(false);
        }
        if to == Some(RowState::Dropped) {
            discard_queued(self, target).await?;
            return Ok(true);
        }
        if to.is_none() && known.is_none() {
            let id = RecordId::new(self.options.ids.next("edge")).map_err(PeerError::Invalid)?;
            let mut state = self.state.lock().await;
            self.social()
                .restore_confirmed_friend(
                    target,
                    id,
                    &self.scope([target]),
                    self.options.clock.now(),
                )
                .await?;
            self.remember(&mut state, target.clone()).await?;
            self.adopt_authority(target).await?;
            self.capture_local_change(&state).await;
            if let Err(error) = self.beat_to(&mut state, target).await {
                self.finding("presence_send_failed", error);
            }
            self.greet_friend(target, None);
            self.reconcile(&mut state).await?;
        }
        // what was queued while they waited now sends through the normal path.
        self.fire(Timer::OutboxReachable(Some(target.clone()), None));
        Ok(true)
    }

    /// asks again whoever is waiting, `target` alone when given, after they come back in reach.
    pub(in crate::peer::core) async fn reconcile_waiting_people(
        self: &Arc<Self>,
        target: Option<&PeerKey>,
    ) -> Result<(), PeerError> {
        let waiting = self.read_people().await?.waiting();
        let mut targets: Vec<PeerKey> = (waiting.friends.into_iter())
            .chain(waiting.apps.into_iter().map(|app| app.authority))
            .filter(|peer| target.is_none_or(|target| target == peer))
            .collect();
        targets.sort_by_key(text);
        targets.dedup();
        for peer in targets {
            self.reconcile_people(&peer).await?;
        }
        Ok(())
    }

    /// the waiting rows, for the snapshot and the backup facade.
    pub(in crate::peer::core) async fn waiting_people(&self) -> Result<WaitingPeople, PeerError> {
        Ok(self.read_people().await?.waiting())
    }
}
