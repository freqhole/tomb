//! the peer's profile and the exchange of referenced avatar pictures.

mod avatar;
mod rules;

use std::collections::{BTreeMap, HashMap};

use serde::{de::DeserializeOwned, Serialize};

use crate::{
    friend::{FriendEdge, FriendStatus},
    identity::PeerKey,
    peer::Stream,
    protocol::CoreMessage,
    record::{Ext, RecordLimits},
    social::{
        evaluate_profile_disclosure, is_avatar_reference, ContactCardEvent, ContactProfile,
        ProfileAudience, ProfileAudienceFacts, ProfileField, RecordId, SocialSnapshot,
        SocialTransaction, PROFILE_PRESENTATION_NAMESPACE,
    },
};

use super::{frame, settings, Context, PeerCore, PeerError};

pub use avatar::AvatarView;
pub(super) use avatar::{agrees as agrees_on_avatar, AvatarExchange};
pub use rules::{PeerProfile, ProfilePatch, ProfileUpdateError};

pub(super) const OWN_PROFILE_KIND: &str = "own_profile";
const OWN_EXT: &str = "peer_core_own_ext";
const FRIEND_EXT: &str = "peer_core_friend_ext";
type ExtVersions = BTreeMap<String, u64>;

fn friends(snapshot: &SocialSnapshot) -> impl Iterator<Item = &FriendEdge> {
    snapshot.edges.iter().filter(|edge| {
        edge.deleted_at.is_none()
            && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
    })
}

impl PeerCore {
    pub async fn profile_get(&self) -> Result<PeerProfile, PeerError> {
        self.inner.ensure_hydrated().await?;
        let _state = self.inner.state.lock().await;
        self.inner.own_profile().await
    }

    pub async fn profile_update(&self, patch: ProfilePatch) -> Result<(), PeerError> {
        let ctx = &self.inner;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let state = ctx.state.lock().await;
        let snapshot = ctx.read(ctx.scope(state.known.iter())).await?;
        let mut profile = ctx.own_profile().await?;
        let rules = snapshot
            .policy
            .profile_rules
            .intersect(&snapshot.policy.app_bounds.profile_rules);
        let changed_ext = patch.ext.is_some();
        let old_avatar = profile.card.avatar.clone();
        if let Some(picture) = patch.apply(&mut profile, rules)? {
            // an interrupted profile write can leave an orphan, never a reference to a missing picture.
            profile.card.avatar = Some(ctx.put_avatar(&picture).await?);
        }
        let message = serde_json::to_value(ctx.profile_response(&profile, &snapshot, true)?)?;
        let mut tx = ctx.options.store.begin().await?;
        ctx.write_profile_record(
            tx.as_mut(),
            OWN_PROFILE_KIND,
            OWN_PROFILE_KIND,
            &profile.card,
        )
        .await?;
        if changed_ext {
            ctx.write_profile_record(tx.as_mut(), OWN_EXT, OWN_EXT, &profile.ext)
                .await?;
        }
        tx.commit().await?;
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&state).await?;
        let peers: Vec<_> = friends(&snapshot)
            .filter_map(|edge| edge.peer_key.clone())
            .collect();
        if old_avatar != profile.card.avatar {
            for peer in &peers {
                ctx.start_avatar_exchange(peer, AvatarExchange::Publish);
            }
        }
        let weak = ctx.weak.clone();
        ctx.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                for peer in peers {
                    match ctx.send(&peer, message.clone()).await {
                        Err(PeerError::Dial(error)) => {
                            tracing::debug!(%error, "profile peer unavailable")
                        }
                        Err(error) => ctx.finding("profile_push_failed", error),
                        Ok(()) => {}
                    }
                }
            },
            &ctx.runtime,
        );
        Ok(())
    }
}

async fn load_record<T: DeserializeOwned>(
    tx: &mut dyn SocialTransaction,
    kind: &str,
) -> Result<Option<T>, PeerError> {
    let id = RecordId::new(kind).map_err(PeerError::Invalid)?;
    tx.load_opaque(kind, &id, RecordLimits::DEFAULT)
        .await?
        .filter(|record| record.deleted_at.is_none())
        .map(|record| serde_json::from_value(record.value).map_err(PeerError::from))
        .transpose()
}

impl Context {
    pub(super) async fn read_contact(
        &self,
        tx: &mut dyn SocialTransaction,
    ) -> Result<ContactProfile, PeerError> {
        let identity = &self.options.identity;
        Ok(load_record(tx, OWN_PROFILE_KIND)
            .await?
            .unwrap_or_else(|| ContactProfile {
                name: identity.name.clone(),
                bio: identity.bio.clone(),
                avatar: identity
                    .avatar
                    .clone()
                    .filter(|hash| is_avatar_reference(hash)),
                accent: identity.accent,
            }))
    }

    async fn own_contact(&self) -> Result<ContactProfile, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = self.read_contact(tx.as_mut()).await;
        tx.rollback().await;
        result
    }

    pub(super) async fn own_profile(&self) -> Result<PeerProfile, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let profile = async {
            Ok(PeerProfile {
                card: self.read_contact(tx.as_mut()).await?,
                ext: load_record(tx.as_mut(), OWN_EXT).await?.unwrap_or_default(),
            })
        }
        .await;
        tx.rollback().await;
        profile
    }

    pub(super) async fn write_profile_record(
        &self,
        tx: &mut dyn SocialTransaction,
        kind: &str,
        id: &str,
        value: &impl Serialize,
    ) -> Result<(), PeerError> {
        settings::put(
            tx,
            kind,
            &RecordId::new(id).map_err(PeerError::Invalid)?,
            self.options.clock.now(),
            serde_json::to_value(value)?,
        )
        .await
    }

    pub(super) async fn friend_ext_versions(
        &self,
        snapshot: &SocialSnapshot,
    ) -> Result<HashMap<PeerKey, ExtVersions>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let rows = tx.list_opaque(FRIEND_EXT, RecordLimits::DEFAULT).await;
        tx.rollback().await;
        let mut ext = HashMap::new();
        for record in rows?
            .into_iter()
            .filter(|record| record.deleted_at.is_none())
        {
            let peer = PeerKey::parse(record.id.as_str())
                .map_err(|_| PeerError::Invalid("invalid friend profile key"))?;
            if friends(snapshot).any(|edge| edge.peer_key.as_ref() == Some(&peer)) {
                let ext_values: BTreeMap<String, serde_json::Value> =
                    serde_json::from_value(record.value)?;
                ext.insert(
                    peer,
                    ext_values
                        .into_iter()
                        .filter_map(|(namespace, value)| {
                            rules::ext_version(&value).map(|v| (namespace, v))
                        })
                        .collect(),
                );
            }
        }
        Ok(ext)
    }

    fn disclosed_fields(
        &self,
        snapshot: &SocialSnapshot,
        friend: bool,
    ) -> Result<Vec<ProfileField>, PeerError> {
        use ProfileField::{Apps, Ext};
        let facts = ProfileAudienceFacts {
            audiences: vec![if friend {
                ProfileAudience::Friend
            } else {
                ProfileAudience::Stranger
            }],
            groups: vec![],
        };
        let policy = &snapshot.policy;
        let mut fields = evaluate_profile_disclosure(
            Some(&policy.profile),
            Some(&facts),
            Some(&policy.app_bounds.allowed_profile_fields),
        )?
        .fields;
        let app_namespace = |field: &ProfileField| matches!(field, Ext(namespace) if namespace != PROFILE_PRESENTATION_NAMESPACE);
        fields.retain(|field| !app_namespace(field));
        if let Some(app) = self
            .options
            .profile_disclosure
            .as_ref()
            .filter(|_| fields.contains(&Apps))
        {
            let registered = app
                .disclosure
                .iter()
                .flat_map(|rule| &rule.fields)
                .filter(|field| app_namespace(field))
                .cloned()
                .collect::<Vec<_>>();
            fields.extend(
                evaluate_profile_disclosure(Some(app), Some(&facts), Some(&registered))?.fields,
            );
        }
        Ok(fields)
    }

    fn profile_response(
        &self,
        profile: &PeerProfile,
        snapshot: &SocialSnapshot,
        friend: bool,
    ) -> Result<CoreMessage, PeerError> {
        use ProfileField::{Accent, Avatar, Bio, Name};
        let fields = self.disclosed_fields(snapshot, friend)?;
        let card = &profile.card;
        let mut ext = Ext::new();
        for field in &fields {
            if let ProfileField::Ext(namespace) = field {
                if let Some(value) = profile.ext.get(namespace) {
                    ext.set(namespace, value.clone());
                }
            }
        }
        let has_accent = fields.contains(&Accent)
            || fields.contains(&ProfileField::Ext(PROFILE_PRESENTATION_NAMESPACE.into()));
        let has_ext = ext.namespaces().next().is_some();
        Ok(CoreMessage::ProfileResponse {
            v: 1,
            username: if fields.contains(&Name) {
                card.name.clone()
            } else {
                String::new()
            },
            bio: if fields.contains(&Bio) {
                card.bio.clone().unwrap_or_default()
            } else {
                String::new()
            },
            avatar_data_url: if fields.contains(&Avatar) {
                card.avatar.clone().unwrap_or_default()
            } else {
                String::new()
            },
            accent_color: card.accent.filter(|_| has_accent),
            profile_doc_id: None,
            profile_updated_at: None,
            is_hub: None,
            ext: has_ext.then_some(ext),
        })
    }

    pub(super) async fn reply_profile(
        &self,
        peer: &PeerKey,
        stream: &dyn Stream,
    ) -> Result<(), PeerError> {
        let state = self.state.lock().await;
        let snapshot = self.read(self.scope([peer])).await?;
        if !avatar::can_exchange(&state, &snapshot, peer) {
            return Ok(());
        }
        let friend = friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(peer));
        let reply = self.profile_response(&self.own_profile().await?, &snapshot, friend)?;
        stream.send(frame::encode(&reply)?).await?;
        Ok(())
    }

    pub(super) async fn receive_profile(
        &self,
        peer: &PeerKey,
        mut card: ContactProfile,
        ext: Option<Ext>,
    ) -> Result<(), PeerError> {
        let state = self.state.lock().await;
        let scope = self.scope([peer]);
        let snapshot = self.read(scope.clone()).await?;
        let Some(edge) = friends(&snapshot).find(|edge| edge.peer_key.as_ref() == Some(peer))
        else {
            return Ok(());
        };
        if !avatar::can_exchange(&state, &snapshot, peer) {
            return Ok(());
        }
        card.avatar = card
            .avatar
            .filter(|value| is_avatar_reference(value))
            .or_else(|| edge.card.as_ref()?.avatar.clone());
        self.social()
            .store_contact_card(
                &ContactCardEvent {
                    peer: peer.clone(),
                    card,
                    authenticated: true,
                },
                &scope,
                self.options.clock.now(),
            )
            .await?;
        let id = peer
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid friend key"))?;
        let mut tx = self.options.store.begin().await?;
        self.write_profile_record(tx.as_mut(), FRIEND_EXT, &id, &ext.unwrap_or_default())
            .await?;
        tx.commit().await?;
        self.sweep_avatars(&state).await?;
        drop(state);
        self.start_avatar_exchange(peer, AvatarExchange::Learned);
        Ok(())
    }
}
