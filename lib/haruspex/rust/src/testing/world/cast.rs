use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    sync::Arc,
};

use async_trait::async_trait;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{
    identity::Ed25519Signer,
    inbox::OpenLink,
    peer::{
        bootstrap::{
            BootstrapError, BootstrapMaterial, BootstrapSettings, Seed, SeedProfile, SeedStores,
        },
        Clock,
    },
    protocol::GroupCard,
    social::{PresenceAudience, Reachability, SenderProfile, UnixMillis},
};

use super::{
    chat,
    persona::{
        CastPersona, CastPersonaAnswer, CastPersonaChatBehavior, CastPersonaCommandScope,
        CastPersonaDecision, CastPersonaPresenceBehavior,
    },
    social_graph::seed_social,
};

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastWorld {
    version: u8,
    pub(crate) people: BTreeMap<String, CastPerson>,
    pub(crate) friends: Vec<CastFriend>,
    pub(crate) requests: Vec<CastRequest>,
    pub(crate) ignored: Vec<CastIgnored>,
    pub(crate) groups: Vec<CastGroup>,
    pub(crate) chats: Vec<chat::CastChat>,
    pub(crate) shares: Vec<CastShare>,
    pub(crate) settings: BTreeMap<String, CastSettings>,
    pub(crate) personas: BTreeMap<String, CastPersona>,
    #[serde(default)]
    pub(crate) seeds: BTreeMap<String, CastNamedSeed>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastNamedSeed {
    pub(crate) people: BTreeMap<String, CastPerson>,
    personas: BTreeMap<String, CastPersona>,
    #[serde(rename = "friends")]
    _friends: Vec<CastFriend>,
    #[serde(rename = "requests")]
    _requests: Vec<CastRequest>,
    #[serde(rename = "ignored")]
    _ignored: Vec<CastIgnored>,
    #[serde(rename = "groups")]
    _groups: Vec<CastGroup>,
    #[serde(rename = "chats")]
    _chats: Vec<chat::CastChat>,
    #[serde(rename = "shares")]
    _shares: Vec<CastShare>,
    #[serde(rename = "settings")]
    _settings: BTreeMap<String, CastSettings>,
    #[serde(rename = "blocks")]
    _blocks: Vec<CastSeedBlock>,
    #[serde(rename = "offline")]
    _offline: Vec<String>,
    #[serde(rename = "apps")]
    _apps: BTreeMap<String, Vec<String>>,
    #[serde(rename = "statuses")]
    _statuses: BTreeMap<String, CastSeedStatus>,
    #[serde(rename = "now")]
    _now: i64,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastSeedBlock {
    #[serde(rename = "owner")]
    _owner: String,
    #[serde(rename = "peer")]
    _peer: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CastSeedStatus {
    #[serde(rename = "text")]
    _text: String,
    #[serde(rename = "emoji", default)]
    _emoji: Option<String>,
    #[serde(rename = "clearAt", default)]
    _clear_at: Option<i64>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastPerson {
    pub(crate) name: String,
    pub(crate) bio: String,
    pub(crate) accent: i64,
    pub(crate) seed: String,
    #[serde(default)]
    status: Option<serde_json::Value>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastFriend {
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) tags: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastRequest {
    pub(crate) from: String,
    pub(crate) to: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastIgnored {
    pub(crate) owner: String,
    pub(crate) requester: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CastGroup {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) accent: i64,
    pub(crate) owner: String,
    pub(crate) members: Vec<String>,
    pub(crate) pending_invitees: Vec<String>,
    pub(crate) created_at: i64,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CastSettings {
    pub(crate) reachability: Reachability,
    pub(crate) presence_audience: PresenceAudience,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastCommandVocabulary {
    version: u8,
    pub(crate) commands: BTreeMap<String, CastCommandDefinition>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CastCommandDefinition {
    args: serde_json::Value,
}

#[derive(Clone)]
pub(crate) struct CastSeed {
    pub(crate) name: String,
    pub(crate) world: CastWorld,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CastShare {
    pub(crate) id: String,
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) app: String,
    pub(crate) title: String,
    pub(crate) payload_ref: OpenLink,
}

#[async_trait]
impl Seed for CastSeed {
    fn secret(&self) -> [u8; 32] {
        cast_secret(&self.world.people[&self.name].seed)
    }

    fn profile(&self) -> SeedProfile {
        let person = &self.world.people[&self.name];
        let settings = self.world.settings[&self.name];
        SeedProfile {
            name: person.name.clone(),
            bio: person.bio.clone(),
            accent: person.accent,
            status: person.status.clone(),
            settings: BootstrapSettings {
                reachability: Some(settings.reachability),
                presence_audience: Some(settings.presence_audience),
                requests: None,
            },
        }
    }

    async fn populate(
        &self,
        stores: &SeedStores<'_>,
        material: &BootstrapMaterial,
        local: &SenderProfile,
        clock: &Arc<dyn Clock>,
    ) -> Result<(), BootstrapError> {
        seed_social(self, stores.social.clone(), material, local, clock).await
    }
}

pub fn cast_seed(name: impl Into<String>) -> Result<Arc<dyn Seed>, BootstrapError> {
    Ok(Arc::new(CastSeed::load(name.into())?))
}

impl CastSeed {
    #[cfg(feature = "test-utils")]
    pub(crate) fn persona(&self) -> CastPersona {
        self.world.personas[&self.name].clone()
    }

    pub(crate) fn load(name: String) -> Result<Self, BootstrapError> {
        let world = parse_cast_world(
            include_str!("../../../fixtures/world/world.json"),
            include_str!("../../../fixtures/world/vocabulary.json"),
        )?;
        let names: Vec<_> = world.people.keys().cloned().collect();
        if !world.people.contains_key(&name) {
            return Err(BootstrapError::UnknownCastName {
                name,
                available: names.join(", "),
            });
        }
        if world.people.len() != world.settings.len()
            || world
                .people
                .keys()
                .any(|person| !world.settings.contains_key(person))
        {
            return Err(BootstrapError::failed(
                "cast settings must match the people",
            ));
        }
        let mut labels = HashSet::new();
        let mut keys = HashSet::new();
        for person in world.people.values() {
            if !labels.insert(person.seed.clone()) {
                return Err(BootstrapError::failed("duplicate cast seed labels"));
            }
            if !keys.insert(
                Ed25519Signer::from_seed(&cast_secret(&person.seed))
                    .key()
                    .clone(),
            ) {
                return Err(BootstrapError::failed("duplicate cast identity keys"));
            }
        }
        let mut pairs = HashSet::new();
        for (from, to) in world
            .friends
            .iter()
            .map(|friend| (&friend.from, &friend.to))
            .chain(
                world
                    .requests
                    .iter()
                    .map(|request| (&request.from, &request.to)),
            )
        {
            if from == to || !world.people.contains_key(from) || !world.people.contains_key(to) {
                return Err(BootstrapError::failed(format!(
                    "invalid cast relationship: {from} to {to}"
                )));
            }
            let pair = if from < to {
                (from.clone(), to.clone())
            } else {
                (to.clone(), from.clone())
            };
            if !pairs.insert(pair) {
                return Err(BootstrapError::failed("duplicate cast relationship"));
            }
        }
        if world
            .friends
            .iter()
            .any(|friend| !crate::social::valid_tag_list(&friend.tags))
        {
            return Err(BootstrapError::failed("invalid cast friend tags"));
        }
        let mut ignored = HashSet::new();
        for row in &world.ignored {
            if row.owner == row.requester
                || !world.people.contains_key(&row.owner)
                || !world.people.contains_key(&row.requester)
                || !ignored.insert((&row.owner, &row.requester))
            {
                return Err(BootstrapError::failed("invalid cast ignored identity"));
            }
        }
        validate_cast_groups(&world)?;
        chat::validate_cast_chats(&world)?;
        let mut share_ids = HashSet::new();
        for share in &world.shares {
            let friends = world.friends.iter().any(|friend| {
                (friend.from == share.from && friend.to == share.to)
                    || (friend.from == share.to && friend.to == share.from)
            });
            if !friends || !share_ids.insert(&share.id) {
                return Err(BootstrapError::failed("invalid cast share"));
            }
        }
        Ok(Self { name, world })
    }
}

pub(crate) fn cast_secret(label: &str) -> [u8; 32] {
    Sha256::digest(format!("haruspex-cast:{label}").as_bytes()).into()
}

pub(crate) fn parse_cast_world(
    world_json: &str,
    vocabulary_json: &str,
) -> Result<CastWorld, BootstrapError> {
    let world: CastWorld = serde_json::from_str(world_json).map_err(BootstrapError::failed)?;
    let vocabulary: CastCommandVocabulary =
        serde_json::from_str(vocabulary_json).map_err(BootstrapError::failed)?;
    if world.version != 7 || vocabulary.version != 1 {
        return Err(BootstrapError::failed(
            "unsupported cast world or vocabulary version",
        ));
    }
    validate_cast_personas(&world, &vocabulary.commands)?;
    for seed in world.seeds.values() {
        if seed.people.len() != seed.personas.len()
            || seed
                .people
                .keys()
                .any(|name| world.people.contains_key(name) || !seed.personas.contains_key(name))
        {
            return Err(BootstrapError::failed(
                "seed people and personas must match and be new",
            ));
        }
        let mut combined = world.clone();
        combined.people.extend(seed.people.clone());
        combined.personas.extend(seed.personas.clone());
        validate_cast_personas(&combined, &vocabulary.commands)?;
    }
    Ok(world)
}

fn validate_cast_personas(
    world: &CastWorld,
    commands: &BTreeMap<String, CastCommandDefinition>,
) -> Result<(), BootstrapError> {
    if world.people.len() != world.personas.len()
        || world
            .people
            .keys()
            .any(|person| !world.personas.contains_key(person))
    {
        return Err(BootstrapError::failed(
            "cast personas must match the people",
        ));
    }
    if commands.is_empty() || commands.keys().any(|name| !name.starts_with('/')) {
        return Err(BootstrapError::failed("invalid persona command vocabulary"));
    }
    if commands.values().any(|command| !command.args.is_object()) {
        return Err(BootstrapError::failed("invalid persona command arguments"));
    }

    for (name, persona) in &world.personas {
        if let Some(request) = &persona.friend_request {
            match request.answer {
                CastPersonaAnswer::Delayed => {
                    let Some(decision) = request.decision else {
                        return Err(BootstrapError::failed(format!(
                            "delayed cast request needs a decision: {name}"
                        )));
                    };
                    match decision {
                        CastPersonaDecision::Accept | CastPersonaDecision::Decline => {}
                    }
                    let Some(after) = request.after.as_deref() else {
                        return Err(BootstrapError::failed(format!(
                            "delayed cast request needs a duration: {name}"
                        )));
                    };
                    super::duration::parse_duration(after).map_err(BootstrapError::failed)?;
                }
                _ if request.decision.is_some() || request.after.is_some() => {
                    return Err(BootstrapError::failed(format!(
                        "non-delayed cast request cannot have a decision or duration: {name}"
                    )));
                }
                _ => {}
            }
        }
        if let Some(chat) = &persona.chat {
            let has_replies = chat.replies.as_ref().is_some_and(|items| !items.is_empty());
            let has_reactions = chat
                .reactions
                .as_ref()
                .is_some_and(|items| !items.is_empty());
            let content_valid = match chat.behavior {
                CastPersonaChatBehavior::Reply => has_replies && !has_reactions,
                CastPersonaChatBehavior::NoReply => !has_replies && !has_reactions,
                CastPersonaChatBehavior::Emoji => !has_replies && has_reactions,
                CastPersonaChatBehavior::Cycle => has_replies || has_reactions,
            };
            if !content_valid
                || chat.replies.as_ref().is_some_and(|items| {
                    items.is_empty() || items.iter().any(|item| item.trim().is_empty())
                })
                || chat.reactions.as_ref().is_some_and(|items| {
                    items.is_empty() || items.iter().any(|item| item.trim().is_empty())
                })
            {
                return Err(BootstrapError::failed(format!(
                    "invalid cast chat behavior content: {name}"
                )));
            }
            if let Some(configured) = &chat.commands {
                let mut enabled = BTreeSet::new();
                match configured.scope {
                    CastPersonaCommandScope::Anyone | CastPersonaCommandScope::Owner => {}
                }
                if configured.enabled.is_empty()
                    || configured
                        .enabled
                        .iter()
                        .any(|command| !commands.contains_key(command) || !enabled.insert(command))
                {
                    return Err(BootstrapError::failed(format!(
                        "invalid cast chat command whitelist: {name}"
                    )));
                }
            }
            if let Some(triggers) = &chat.triggers {
                let mut phrases = BTreeSet::new();
                for trigger in triggers {
                    if trigger.phrase.trim().is_empty()
                        || !phrases.insert(&trigger.phrase)
                        || (trigger.reply.is_some() == trigger.reaction.is_some())
                        || trigger
                            .reply
                            .as_ref()
                            .is_some_and(|text| text.trim().is_empty())
                        || trigger
                            .reaction
                            .as_ref()
                            .is_some_and(|text| text.trim().is_empty())
                    {
                        return Err(BootstrapError::failed(format!(
                            "invalid cast chat trigger: {name}"
                        )));
                    }
                }
            }
        }
        if let Some(presence) = &persona.presence {
            match presence.behavior {
                CastPersonaPresenceBehavior::Flap => {}
            }
            super::duration::parse_duration(&presence.online_for)
                .map_err(BootstrapError::failed)?;
            super::duration::parse_duration(&presence.offline_for)
                .map_err(BootstrapError::failed)?;
        }
        if let Some(actions) = &persona.app_use {
            for action in actions {
                if action.app.trim().is_empty() || action.action.trim().is_empty() {
                    return Err(BootstrapError::failed(format!(
                        "invalid cast app action: {name}"
                    )));
                }
                super::duration::parse_duration(&action.every).map_err(BootstrapError::failed)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn cast_group_id(name: &str) -> String {
    format!("group-{}", name.to_lowercase().replace(' ', "-"))
}

pub(crate) fn cast_group_invite_id(group_id: &str, invitee: &str) -> String {
    format!("invite-{group_id}-{invitee}")
}

pub(crate) fn validate_cast_groups(world: &CastWorld) -> Result<(), BootstrapError> {
    let friendships: HashSet<_> = world
        .friends
        .iter()
        .map(|friend| {
            let mut pair = [friend.from.as_str(), friend.to.as_str()];
            pair.sort_unstable();
            pair
        })
        .collect();
    let mut ids = HashSet::new();
    for group in &world.groups {
        let id = cast_group_id(&group.name);
        if !ids.insert(id.clone()) {
            return Err(BootstrapError::failed(format!(
                "duplicate cast group id: {id}"
            )));
        }
        if !world.people.contains_key(&group.owner)
            || !GroupCard::new(
                group.name.clone(),
                Some(group.description.clone()),
                Some(group.accent),
            )
            .within_bounds()
        {
            return Err(BootstrapError::failed(format!(
                "invalid cast group: {}",
                group.name
            )));
        }
        let mut roster = HashSet::new();
        for name in group.members.iter().chain(&group.pending_invitees) {
            if !world.people.contains_key(name) || name == &group.owner || !roster.insert(name) {
                return Err(BootstrapError::failed(format!(
                    "invalid cast group roster: {}",
                    group.name
                )));
            }
            let mut pair = [group.owner.as_str(), name.as_str()];
            pair.sort_unstable();
            if !friendships.contains(&pair) {
                return Err(BootstrapError::failed(format!(
                    "cast group member is not a friend of its owner: {} and {name}",
                    group.owner
                )));
            }
        }
        UnixMillis::new(group.created_at).map_err(BootstrapError::failed)?;
    }
    Ok(())
}
