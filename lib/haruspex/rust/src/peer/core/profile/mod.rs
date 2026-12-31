//! the peer's profile and the exchange of referenced avatar pictures.

mod avatar;
mod mutuals;
mod relay_hubs;
mod rules;

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

use crate::{
    acl::Resource,
    friend::{FriendEdge, FriendStatus},
    identity::PeerKey,
    peer::Stream,
    protocol::{messages::ProfileStatusWire, Capabilities, CoreMessage},
    record::{canonical_json, Enveloped, Ext, ExtRegistry, RecordLimits},
    social::{
        authorize, evaluate_profile_disclosure, grants_from_records_with_policy, validate_status,
        Admission, AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller,
        ContactCardEvent, ContactProfile, ProfileAudience, ProfileAudienceFacts, ProfileField,
        ProfileStatus, Reachability, RecordId, Scope, SocialSnapshot, SocialTransaction, Verb,
        PROFILE_PRESENTATION_NAMESPACE, REQUEST_PROFILE_KEY,
    },
};

use crate::social::mutuals::MUTUALS_KEY_NAMESPACE;

use super::{devices::Sender, frame, settings, Context, PeerCore, PeerError};

pub use avatar::AvatarView;
pub(super) use avatar::{
    agrees as agrees_on_avatar, is_avatar_data, reference as avatar_reference, AvatarExchange,
};
pub(super) use mutuals::MutualsState;
pub use rules::{PeerProfile, ProfilePatch, ProfileUpdateError};

pub(super) const OWN_PROFILE_KIND: &str = "own_profile";
const OWN_EXT: &str = "peer_core_own_ext";
const FRIEND_EXT: &str = "peer_core_friend_ext";
const FRIEND_STATUS: &str = "peer_core_friend_status";
const HOSTED_APPS: &str = "haruspex.hosted-apps";
/// namespaces only haruspex writes: never patched in, shown, or passed through as app ext.
const PEER_OWNED: [&str; 3] = [HOSTED_APPS, MUTUALS_KEY_NAMESPACE, relay_hubs::RELAY_HUBS];
type ExtVersions = BTreeMap<String, u64>;

/// a hosted app advertised by the authenticated friend who is its request authority.
#[derive(Debug, Serialize, Deserialize, zod_gen_derive::ZodSchema)]
#[non_exhaustive]
pub struct FriendHostedApp {
    pub id: String,
    pub name: String,
    /// the authority's sealing evidence for this app, opaque; checked against the friend and app
    /// before any use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission: Option<String>,
}

impl FriendHostedApp {
    fn valid(&self) -> bool {
        !self.id.is_empty()
            && self.id.len() <= 256
            && !self.name.is_empty()
            && self.admission.as_ref().is_none_or(|admission| {
                !admission.is_empty()
                    && admission.len() <= crate::relay::admission::offer::MAX_OFFER_CHARS
                    && admission
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
    }
}

#[derive(Serialize, Deserialize)]
struct HostedApps {
    v: u8,
    apps: Vec<FriendHostedApp>,
}

/// the stored own profile: the card, with the status beside it so a contact card never carries one.
#[derive(Serialize, Deserialize)]
pub(super) struct OwnRecord {
    #[serde(flatten)]
    pub(super) card: ContactProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) status: Option<ProfileStatus>,
    /// the own mutuals key, shared by the own devices and sent to accepted friends only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) mutuals_key: Option<String>,
}

impl From<&crate::social::SenderProfile> for OwnRecord {
    fn from(profile: &crate::social::SenderProfile) -> Self {
        Self {
            card: ContactProfile {
                name: profile.name.clone(),
                bio: profile.bio.clone(),
                avatar: avatar_reference(profile.avatar.as_deref()),
                accent: profile.accent,
            },
            status: None,
            mutuals_key: None,
        }
    }
}

/// a status whose `clearAt` has passed is already gone, even before its clear is written.
fn current(status: Option<ProfileStatus>, now: i64) -> Option<ProfileStatus> {
    status.filter(|status| status.clear_at.is_none_or(|at| at > now))
}

fn friends(snapshot: &SocialSnapshot) -> impl Iterator<Item = &FriendEdge> {
    snapshot.edges.iter().filter(|edge| {
        edge.deleted_at.is_none()
            && matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
    })
}

fn disclosed_card(card: &ContactProfile, fields: &[ProfileField]) -> ContactProfile {
    use ProfileField::{Accent, Avatar, Bio, Ext, Name};
    ContactProfile {
        name: if fields.contains(&Name) {
            card.name.clone()
        } else {
            String::new()
        },
        bio: card.bio.as_ref().filter(|_| fields.contains(&Bio)).cloned(),
        avatar: card
            .avatar
            .as_ref()
            .filter(|_| fields.contains(&Avatar))
            .cloned(),
        accent: card.accent.filter(|_| {
            fields.contains(&Accent) || fields.contains(&Ext(PROFILE_PRESENTATION_NAMESPACE.into()))
        }),
    }
}

fn revision(message: &CoreMessage) -> Result<String, PeerError> {
    let json = canonical_json(&serde_json::to_value(message)?)?;
    Ok(blake3::hash(json.as_bytes()).to_hex().to_string())
}

impl PeerCore {
    #[cfg(feature = "iroh")]
    pub(in crate::peer) async fn seed_linked_status(
        store: &dyn crate::social::SocialStore,
        profile: &crate::social::SenderProfile,
        status: &ProfileStatus,
        now: crate::social::UnixMillis,
    ) -> Result<(), PeerError> {
        let status = validate_status(&serde_json::to_value(status)?, None)
            .map_err(ProfileUpdateError::from)?;
        let mut tx = store.begin().await?;
        if load_record::<OwnRecord>(tx.as_mut(), OWN_PROFILE_KIND)
            .await?
            .is_some()
        {
            tx.rollback().await;
            return Ok(());
        }
        let own = OwnRecord {
            status: Some(status),
            ..OwnRecord::from(profile)
        };
        settings::put(
            tx.as_mut(),
            OWN_PROFILE_KIND,
            &RecordId::new(OWN_PROFILE_KIND).map_err(PeerError::Invalid)?,
            now,
            serde_json::to_value(own)?,
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn profile_get(&self) -> Result<PeerProfile, PeerError> {
        self.inner.ensure_hydrated().await?;
        let _state = self.inner.state.lock().await;
        self.inner.own_profile().await
    }

    pub async fn profile_update(&self, patch: ProfilePatch) -> Result<(), PeerError> {
        self.inner.update_profile(patch).await
    }
}

impl Context {
    /// a status clear from the clock is an edit like any other, so friends and siblings hear of it.
    pub(super) async fn update_profile(
        self: &Arc<Self>,
        patch: ProfilePatch,
    ) -> Result<(), PeerError> {
        let ctx = self;
        let _changed = ctx.changed_on_return();
        ctx.ensure_hydrated().await?;
        let mut state = ctx.state.lock().await;
        let snapshot = ctx.read(ctx.scope(state.known.iter())).await?;
        let mut profile = ctx.own_profile().await?;
        let rules = snapshot
            .policy
            .profile_rules
            .intersect(&snapshot.policy.app_bounds.profile_rules);
        let changed_ext = patch.ext.is_some();
        let old_avatar = profile.card.avatar.clone();
        if let Some(picture) = patch.apply(&mut profile, rules, ctx.options.clock.now().get())? {
            // an interrupted profile write can leave an orphan, never a reference to a missing picture.
            profile.card.avatar = Some(ctx.put_avatar(&picture).await?);
        }
        let mut tx = ctx.options.store.begin().await?;
        let mutuals_key = ctx.read_own(tx.as_mut()).await?.mutuals_key;
        ctx.write_profile_record(
            tx.as_mut(),
            OWN_PROFILE_KIND,
            OWN_PROFILE_KIND,
            &OwnRecord {
                card: profile.card.clone(),
                status: profile.status.clone(),
                mutuals_key,
            },
        )
        .await?;
        if changed_ext {
            ctx.write_profile_record(tx.as_mut(), OWN_EXT, OWN_EXT, &profile.ext)
                .await?;
        }
        tx.commit().await?;
        ctx.arm_status(&mut state, profile.status.as_ref());
        ctx.capture_local_change(&state).await;
        ctx.sweep_avatars(&mut state).await?;
        let peers: Vec<_> = friends(&snapshot)
            .filter_map(|edge| edge.peer_key.clone())
            .collect();
        if old_avatar != profile.card.avatar {
            for peer in &peers {
                ctx.start_avatar_exchange(peer, AvatarExchange::Publish);
            }
        }
        let messages = ctx.profile_messages(&profile, &snapshot).await?;
        ctx.spawn_profile_push(messages);
        Ok(())
    }

    /// the profile each current friend gets: accepted friends also get the mutuals key.
    async fn profile_messages(
        &self,
        profile: &PeerProfile,
        snapshot: &SocialSnapshot,
    ) -> Result<Vec<(PeerKey, Value)>, PeerError> {
        let mut plain = None;
        let mut keyed = None;
        let mut messages = Vec::new();
        for edge in friends(snapshot) {
            let Some(peer) = edge.peer_key.clone() else {
                continue;
            };
            let accepted = edge.status == FriendStatus::Accepted;
            let slot = if accepted { &mut keyed } else { &mut plain };
            if slot.is_none() {
                *slot = Some(serde_json::to_value(
                    self.profile_response(profile, snapshot, true, accepted)
                        .await?,
                )?);
            }
            messages.push((peer, slot.clone().unwrap()));
        }
        Ok(messages)
    }

    fn spawn_profile_push(&self, messages: Vec<(PeerKey, Value)>) {
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                for (peer, message) in messages {
                    match ctx.send(&peer, message).await {
                        Err(PeerError::Dial(error)) => {
                            tracing::debug!(%error, "profile peer unavailable")
                        }
                        Err(error) => ctx.finding("profile_push_failed", error),
                        Ok(()) => {}
                    }
                }
            },
            &self.runtime,
        );
    }

    /// friends learn a change now when reachable, otherwise from the next profile request.
    pub(super) async fn push_profile(&self) -> Result<(), PeerError> {
        let snapshot = {
            let state = self.state.lock().await;
            self.read(self.scope(state.known.iter())).await?
        };
        let profile = self.own_profile().await?;
        let messages = self.profile_messages(&profile, &snapshot).await?;
        self.spawn_profile_push(messages);
        Ok(())
    }

    /// the profile a just-accepted friend gets at once, if they are still accepted.
    async fn profile_greeting(&self, peer: &PeerKey) -> Result<Option<Value>, PeerError> {
        let snapshot = self.read(self.scope([peer])).await?;
        if !friends(&snapshot).any(|edge| {
            edge.status == FriendStatus::Accepted && edge.peer_key.as_ref() == Some(peer)
        }) {
            return Ok(None);
        }
        let reply = self
            .profile_response(&self.own_profile().await?, &snapshot, true, true)
            .await?;
        Ok(Some(serde_json::to_value(reply)?))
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
    pub(super) async fn read_own(
        &self,
        tx: &mut dyn SocialTransaction,
    ) -> Result<OwnRecord, PeerError> {
        Ok(load_record(tx, OWN_PROFILE_KIND)
            .await?
            .unwrap_or_else(|| OwnRecord::from(&self.options.identity)))
    }

    pub(super) async fn own_record(&self) -> Result<OwnRecord, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let result = self.read_own(tx.as_mut()).await;
        tx.rollback().await;
        result
    }

    async fn own_contact(&self) -> Result<ContactProfile, PeerError> {
        Ok(self.own_record().await?.card)
    }

    pub(super) async fn own_profile(&self) -> Result<PeerProfile, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let profile = async {
            let mut own = self.read_own(tx.as_mut()).await?;
            let social = tx.load(&self.scope([])).await?;
            let values = settings::load_values(tx.as_mut()).await?;
            own.status = self.project_app_status(own.status, &social.app_grants, &values)?;
            Ok(PeerProfile {
                card: own.card,
                ext: load_record(tx.as_mut(), OWN_EXT).await?.unwrap_or_default(),
                status: current(own.status, self.options.clock.now().get()),
            })
        }
        .await;
        tx.rollback().await;
        profile
    }

    fn project_app_status(
        &self,
        manual: Option<ProfileStatus>,
        records: &[Enveloped<AppGrantBody>],
        settings: &serde_json::Map<String, Value>,
    ) -> Result<Option<ProfileStatus>, PeerError> {
        let now = self.options.clock.now().get();
        if let Some(manual) = current(manual, now) {
            return Ok(Some(manual));
        }
        let empty_registry = ExtRegistry::new();
        let registry = self
            .options
            .app_extensions
            .as_ref()
            .map_or(&empty_registry, |extensions| extensions.registry());
        let grants = grants_from_records_with_policy(records, RecordLimits::DEFAULT, registry)
            .map_err(|_| PeerError::Invalid("invalid app grant"))?;
        let policy = AuthorizationPolicy {
            unlisted: self.options.unlisted_apps,
            ..Default::default()
        };
        let activity = settings.get("app_activity").and_then(Value::as_object);
        let statuses = settings.get("app_statuses").and_then(Value::as_object);
        // newest HLC wins; ties use descending app id for stable projection.
        let mut selected: Option<(String, String, ProfileStatus)> = None;
        if let (Some(activity), Some(statuses)) = (activity, statuses) {
            for (app, value) in statuses {
                if activity.get(app).and_then(Value::as_bool) != Some(true) {
                    continue;
                }
                let Some(row) = value.as_object() else {
                    continue;
                };
                let Some(hlc) = row.get("hlc").and_then(Value::as_str) else {
                    continue;
                };
                if crate::sync::hlc::parse_hlc(hlc).is_none() {
                    continue;
                }
                let Some(status) = row.get("status").filter(|value| !value.is_null()) else {
                    continue;
                };
                let status: ProfileStatus = match serde_json::from_value(status.clone()) {
                    Ok(status) => status,
                    Err(_) => continue,
                };
                let Ok(status) = validate_status(&serde_json::to_value(status)?, Some(now)) else {
                    continue;
                };
                if authorize(
                    &policy,
                    &grants,
                    registry,
                    &Caller::new(app.clone()),
                    &Scope::Action {
                        name: "status:write".to_owned(),
                    },
                    Verb::Write,
                    now,
                ) != AuthorizationDecision::Allow
                {
                    continue;
                }
                let candidate = (
                    hlc.to_owned(),
                    app.clone(),
                    ProfileStatus {
                        via: Some(app.clone()),
                        ..status
                    },
                );
                if selected
                    .as_ref()
                    .is_none_or(|(clock, owner, _)| (&candidate.0, &candidate.1) > (clock, owner))
                {
                    selected = Some(candidate);
                }
            }
        }
        Ok(selected.map(|(_, _, status)| status))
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

    /// what each current friend has shown us of one kind, as stored.
    async fn friend_rows(
        &self,
        kind: &str,
        snapshot: &SocialSnapshot,
    ) -> Result<Vec<(PeerKey, Value)>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let rows = tx.list_opaque(kind, RecordLimits::DEFAULT).await;
        tx.rollback().await;
        let mut found = Vec::new();
        for record in rows?
            .into_iter()
            .filter(|record| record.deleted_at.is_none())
        {
            let peer = PeerKey::parse(record.id.as_str())
                .map_err(|_| PeerError::Invalid("invalid friend profile key"))?;
            if friends(snapshot).any(|edge| edge.peer_key.as_ref() == Some(&peer)) {
                found.push((peer, record.value));
            }
        }
        Ok(found)
    }

    pub(super) async fn friend_profile_ext(
        &self,
        snapshot: &SocialSnapshot,
    ) -> Result<
        (
            HashMap<PeerKey, ExtVersions>,
            HashMap<PeerKey, Vec<FriendHostedApp>>,
        ),
        PeerError,
    > {
        let mut ext = HashMap::new();
        let mut hosted = HashMap::new();
        for (peer, value) in self.friend_rows(FRIEND_EXT, snapshot).await? {
            let mut ext_values: BTreeMap<String, Value> = serde_json::from_value(value)?;
            // peer-owned: the key is read by the mutuals lookup, the hubs by relay refresh,
            // never shown as app namespaces.
            ext_values.remove(MUTUALS_KEY_NAMESPACE);
            ext_values.remove(relay_hubs::RELAY_HUBS);
            if let Some(HostedApps { v: 1, mut apps }) = ext_values
                .remove(HOSTED_APPS)
                .and_then(|value| serde_json::from_value(value).ok())
            {
                apps.retain(FriendHostedApp::valid);
                apps.sort_by(|left, right| left.id.cmp(&right.id));
                apps.dedup_by(|left, right| left.id == right.id);
                if !apps.is_empty() {
                    hosted.insert(peer.clone(), apps);
                }
            }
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
        Ok((ext, hosted))
    }

    /// each current friend's status while it has not passed its `clearAt`.
    pub(super) async fn friend_statuses(
        &self,
        snapshot: &SocialSnapshot,
    ) -> Result<HashMap<PeerKey, ProfileStatus>, PeerError> {
        let now = self.options.clock.now().get();
        Ok(self
            .friend_rows(FRIEND_STATUS, snapshot)
            .await?
            .into_iter()
            .filter_map(|(peer, value)| {
                let mut status = validate_status(&value, None).ok()?;
                status.via = value
                    .get("via")
                    .and_then(Value::as_str)
                    .filter(|via| !via.is_empty())
                    .map(str::to_owned);
                Some((peer, current(Some(status), now)?))
            })
            .collect())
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

    pub(super) async fn request_profile(
        &self,
        recipient: &PeerKey,
    ) -> Result<Option<Ext>, PeerError> {
        let mut tx = self.options.store.begin().await?;
        let card = async {
            let snapshot = tx.load(&self.scope([recipient])).await?;
            let friend = friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(recipient));
            let fields = self.disclosed_fields(&snapshot, friend)?;
            Ok::<_, PeerError>(
                disclosed_card(&self.read_own(tx.as_mut()).await?.card, &fields).for_request(),
            )
        }
        .await;
        tx.rollback().await;
        let Some(card) = card? else {
            return Ok(None);
        };
        let mut ext = Ext::new();
        ext.set_typed(REQUEST_PROFILE_KEY, &card)?;
        Ok(Some(ext))
    }

    async fn hosted_apps_for_profile(&self) -> Vec<FriendHostedApp> {
        use crate::peer::admin::AdminResourceKind;

        let (Some(authority), Some(host)) = (
            self.options.admin_authority.as_ref(),
            self.options.resource_host.as_ref(),
        ) else {
            return Vec::new();
        };
        let mut apps = Vec::new();
        for entry in self.registered_apps().await {
            if !entry.is_discoverable()
                || !authority.resources().iter().any(|resource| {
                    resource.kind == AdminResourceKind::App && resource.id == entry.app
                })
            {
                continue;
            }
            let admission = self.admission_offer(&entry.app).await;
            let app = FriendHostedApp {
                id: entry.app,
                name: entry.name,
                admission,
            };
            if app.valid()
                && host
                    .policy(&Resource::app(&app.id))
                    .await
                    .is_ok_and(|policy| policy.validate().is_ok())
            {
                apps.push(app);
            }
        }
        apps.sort_by(|left, right| left.id.cmp(&right.id));
        apps
    }

    async fn profile_response(
        &self,
        profile: &PeerProfile,
        snapshot: &SocialSnapshot,
        friend: bool,
        accepted: bool,
    ) -> Result<CoreMessage, PeerError> {
        use ProfileField::{Apps, Bio};
        let fields = self.disclosed_fields(snapshot, friend)?;
        let card = disclosed_card(&profile.card, &fields);
        let mut ext = Ext::new();
        for field in &fields {
            if let ProfileField::Ext(namespace) = field {
                if let Some(value) = profile
                    .ext
                    .get(namespace)
                    .filter(|_| !PEER_OWNED.contains(&namespace.as_str()))
                {
                    ext.set(namespace, value.clone());
                }
            }
        }
        if friend {
            self.disclose_relay_hubs(&mut ext).await?;
        }
        if accepted {
            ext.set(MUTUALS_KEY_NAMESPACE, self.mutuals_key_ext().await?);
        }
        if friend && fields.contains(&Apps) {
            let apps = self.hosted_apps_for_profile().await;
            if !apps.is_empty() {
                ext.set_typed(HOSTED_APPS, &HostedApps { v: 1, apps })?;
                if !ext.is_valid() {
                    ext.remove(HOSTED_APPS);
                }
            }
        }
        let has_ext = ext.namespaces().next().is_some();
        Ok(CoreMessage::ProfileResponse {
            v: 1,
            username: card.name,
            bio: card.bio.unwrap_or_default(),
            avatar_data_url: card.avatar.unwrap_or_default(),
            accent_color: card.accent,
            profile_doc_id: None,
            profile_updated_at: None,
            is_hub: None,
            ext: has_ext.then_some(ext),
            // the status goes out with the bio, to whoever may see the bio.
            status: profile
                .status
                .clone()
                .filter(|_| fields.contains(&Bio))
                .map(|status| ProfileStatusWire {
                    text: status.text,
                    emoji: status.emoji,
                    clear_at: status.clear_at,
                    via: status.via,
                }),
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
        let accepted = friends(&snapshot).any(|edge| {
            edge.status == FriendStatus::Accepted && edge.peer_key.as_ref() == Some(peer)
        });
        let reply = self
            .profile_response(&self.own_profile().await?, &snapshot, friend, accepted)
            .await?;
        stream.send(frame::encode(&reply)?).await?;
        Ok(())
    }

    pub(super) async fn profile_capabilities(
        &self,
        mut local: Capabilities,
        peer: Option<&PeerKey>,
    ) -> Result<Capabilities, PeerError> {
        if let Some(peer) = peer.filter(|peer| *peer != self.key()) {
            // relay hand-offs can run under the state lock.
            let stored = settings::load(self.options.store.as_ref()).await?;
            let reachability = self.options.setting_locks.reachability.as_ref().map_or(
                stored.reachability.unwrap_or(self.options.reachability),
                |lock| lock.value,
            );
            let snapshot = self.read(self.scope([peer])).await?;
            let friend = friends(&snapshot).find(|edge| edge.peer_key.as_ref() == Some(peer));
            if let Some(edge) = friend.filter(|_| reachability != Reachability::Nobody) {
                let accepted = edge.status == FriendStatus::Accepted;
                let reply = self
                    .profile_response(&self.own_profile().await?, &snapshot, true, accepted)
                    .await?;
                local.profile_revision = Some(revision(&reply)?);
            }
        }
        Ok(local)
    }

    pub(super) fn observe_profile_revision(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        remote: &Capabilities,
    ) {
        let Some(revision) = remote.profile_revision.clone() else {
            return;
        };
        if peer == self.key() {
            return;
        }
        let peer = peer.clone();
        let device = device.clone();
        let weak = self.weak.clone();
        self.tasks.lock().unwrap().spawn_on(
            async move {
                let Some(ctx) = weak.upgrade() else { return };
                if !ctx.profile_fetches.lock().unwrap().insert(peer.clone()) {
                    return;
                }
                let _changed = ctx.changed_on_return();
                let result = ctx.fetch_profile(&peer, &device, &revision).await;
                ctx.profile_fetches.lock().unwrap().remove(&peer);
                if let Err(error) = result {
                    ctx.finding("profile_fetch_failed", error);
                }
            },
            &self.runtime,
        );
    }

    async fn fetch_profile(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        revision: &str,
    ) -> Result<(), PeerError> {
        if !matches!(self.resolve_device(device).await?, Sender::Friend(ref identity) if identity == peer)
        {
            return Ok(());
        }
        let known = {
            let state = self.state.lock().await;
            let known = state.received_profile_revisions.get(peer);
            if known.is_some_and(|v| v == revision) {
                return Ok(());
            }
            let snapshot = self.read(self.scope([peer])).await?;
            if !avatar::can_exchange(&state, &snapshot, peer)
                || !friends(&snapshot).any(|edge| edge.peer_key.as_ref() == Some(peer))
            {
                return Ok(());
            }
            known.cloned()
        };
        let Ok(stream) = self.dial_friend(device, peer).await else {
            return Ok(());
        };
        let result = self
            .within_exchange_deadline(async {
                {
                    let state = self.state.lock().await;
                    self.announce_devices(&state, peer, stream.as_ref()).await?;
                }
                stream
                    .send(frame::encode(&CoreMessage::ProfileRequest { v: 1 })?)
                    .await?;
                Ok(stream.next_frame().await?)
            })
            .await;
        stream.close();
        let Some(payload) = result? else {
            return Ok(());
        };
        if self.budget_frame(device, &payload).await
            && matches!(self.admit(peer, &payload).await?, Admission::Answer)
            && !self
                .refuses_version(peer, "profile-response", stream.as_ref(), true)
                .await
        {
            if let frame::WireMessage::Core(message) = frame::decode_wire(&payload)? {
                self.receive_profile(peer, device, *message, Some(known.as_deref()))
                    .await?;
            }
        }
        Ok(())
    }

    /// keeps what a friend showed us: the card, the app namespaces and the status. a reply
    /// without a status, or with one that breaks the profile rules, clears the status kept.
    pub(super) async fn receive_profile(
        &self,
        peer: &PeerKey,
        device: &PeerKey,
        message: CoreMessage,
        before_fetch: Option<Option<&str>>,
    ) -> Result<(), PeerError> {
        if !matches!(message, CoreMessage::ProfileResponse { .. }) {
            return Ok(());
        }
        let actual_revision = revision(&message)?;
        let CoreMessage::ProfileResponse {
            username,
            bio,
            avatar_data_url,
            accent_color,
            ext,
            status,
            ..
        } = message
        else {
            unreachable!()
        };
        let mut state = self.state.lock().await;
        // a push may have already updated the card while this request was in flight.
        if before_fetch.is_some_and(|known| {
            state
                .received_profile_revisions
                .get(peer)
                .map(String::as_str)
                != known
        }) || !matches!(self.resolve_device(device).await?, Sender::Friend(ref identity) if identity == peer)
        {
            return Ok(());
        }

        let scope = self.scope([peer]);
        let snapshot = self.read(scope.clone()).await?;
        let Some(edge) = friends(&snapshot).find(|edge| edge.peer_key.as_ref() == Some(peer))
        else {
            return Ok(());
        };
        if !avatar::can_exchange(&state, &snapshot, peer) {
            return Ok(());
        }
        let id = peer
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid friend key"))?;
        let previous = edge.card.as_ref();
        let avatar = if avatar_data_url.is_empty() {
            None
        } else {
            avatar_reference(Some(&avatar_data_url)).or_else(|| previous?.avatar.clone())
        };
        let name = if username.is_empty() {
            previous.map_or_else(|| id.clone(), |card| card.name.clone())
        } else {
            username
        };
        let avatar_changed = previous.and_then(|card| card.avatar.as_ref()) != avatar.as_ref();
        self.social()
            .store_contact_card(
                &ContactCardEvent {
                    peer: peer.clone(),
                    card: ContactProfile {
                        name,
                        bio: Some(bio),
                        avatar,
                        accent: accent_color,
                    },
                    authenticated: true,
                },
                &scope,
                self.options.clock.now(),
            )
            .await?;
        let mut tx = self.options.store.begin().await?;
        self.write_profile_record(tx.as_mut(), FRIEND_EXT, &id, &ext.unwrap_or_default())
            .await?;
        let status = status
            .map(serde_json::to_value)
            .transpose()?
            .and_then(|value| {
                let via = value
                    .get("via")
                    .and_then(Value::as_str)
                    .filter(|via| !via.is_empty())
                    .map(str::to_owned);
                validate_status(&value, None).ok().map(|mut status| {
                    status.via = via;
                    status
                })
            });
        self.write_profile_record(tx.as_mut(), FRIEND_STATUS, &id, &status)
            .await?;
        tx.commit().await?;
        self.sweep_avatars(&mut state).await?;
        state
            .received_profile_revisions
            .insert(peer.clone(), actual_revision);
        drop(state);
        if avatar_changed {
            self.start_avatar_exchange(peer, AvatarExchange::Profile);
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn profile_revision_matches_canonical_wire_vector() {
    let message = serde_json::from_value(serde_json::json!({
        "type": "profile-response", "v": 1, "username": "old name", "bio": "old bio",
        "avatarDataUrl": "", "status": { "text": "away" },
    }))
    .unwrap();
    assert_eq!(
        revision(&message).unwrap(),
        "a5014d1fb21a1859bc88e817e550b35bd9d59802e9ef29ae627611300d6f5013",
    );
}
