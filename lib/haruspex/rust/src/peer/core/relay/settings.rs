use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::{
    identity::PeerKey,
    relay::{RelayHoldFor, RelayPolicy},
};

use super::super::{settings, Context, PeerCore, PeerError, PeerRelayOptions};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ZodSchema)]
pub enum RelayUse {
    #[serde(rename = "use")]
    Use,
    #[serde(rename = "off")]
    Off,
}

#[derive(Debug, Clone, Deserialize, Serialize, ZodSchema)]
#[serde(deny_unknown_fields)]
pub struct RelayConnection {
    pub key: PeerKey,
    pub policy: RelayUse,
}

#[derive(Debug, Clone, Serialize, ZodSchema)]
pub struct RelayConnections {
    pub relays: Vec<RelayConnection>,
    pub holding: RelayPolicy,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::peer::core) struct SyncedRelayHolding {
    hold_for: RelayHoldFor,
    max_items: u64,
    max_per_peer: u64,
    max_per_target: u64,
    max_payload_bytes: u64,
    max_ttl_ms: u64,
}

impl From<&RelayPolicy> for SyncedRelayHolding {
    fn from(policy: &RelayPolicy) -> Self {
        Self {
            hold_for: policy.hold_for,
            max_items: policy.max_items,
            max_per_peer: policy.max_per_peer,
            max_per_target: policy.max_per_target,
            max_payload_bytes: policy.max_payload_bytes,
            max_ttl_ms: policy.max_ttl_ms,
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum RelaySettingsError {
    #[error("relay support is not configured")]
    NotAvailable,
    #[error("{0}")]
    Refused(&'static str),
    #[error(transparent)]
    Peer(#[from] PeerError),
}

enum RelayEdit {
    Add,
    Remove,
    Policy(RelayUse),
}

pub(in crate::peer::core) fn configured(
    options: &PeerRelayOptions,
    stored: Option<Vec<RelayConnection>>,
) -> Vec<RelayConnection> {
    stored.unwrap_or_else(|| {
        let mut seen = std::collections::HashSet::new();
        options
            .relays
            .iter()
            .filter(|key| seen.insert(*key))
            .map(|key| RelayConnection {
                key: key.clone(),
                policy: RelayUse::Use,
            })
            .collect()
    })
}

pub(super) async fn holding_policy(
    ctx: &Context,
    options: &PeerRelayOptions,
) -> Result<RelayPolicy, PeerError> {
    let stored = settings::load(ctx.options.store.as_ref()).await?;
    Ok(effective_holding(options, stored.relay_holding))
}

fn effective_holding(
    options: &PeerRelayOptions,
    stored: Option<SyncedRelayHolding>,
) -> RelayPolicy {
    let mut policy = options.policy.clone();
    if let Some(stored) = stored {
        policy.hold_for = stored.hold_for;
        policy.max_items = stored.max_items;
        policy.max_per_peer = stored.max_per_peer;
        policy.max_per_target = stored.max_per_target;
        policy.max_payload_bytes = stored.max_payload_bytes;
        policy.max_ttl_ms = stored.max_ttl_ms;
    }
    policy
}

impl PeerCore {
    pub fn has_relay_settings(&self) -> bool {
        self.inner.options.relay.is_some()
    }

    /// the device's own configured relays and its effective holding policy.
    pub async fn relay_connections(&self) -> Result<RelayConnections, RelaySettingsError> {
        let ctx = &self.inner;
        let options = ctx
            .options
            .relay
            .as_ref()
            .ok_or(RelaySettingsError::NotAvailable)?;
        let stored = settings::load(ctx.options.store.as_ref()).await?;
        Ok(RelayConnections {
            relays: configured(options, stored.relays),
            holding: effective_holding(options, stored.relay_holding),
        })
    }

    pub async fn add_relay(&self, key: &PeerKey) -> Result<(), RelaySettingsError> {
        self.change_relay(key, RelayEdit::Add).await
    }

    pub async fn remove_relay(&self, key: &PeerKey) -> Result<(), RelaySettingsError> {
        self.change_relay(key, RelayEdit::Remove).await
    }

    pub async fn set_relay_policy(
        &self,
        key: &PeerKey,
        policy: RelayUse,
    ) -> Result<(), RelaySettingsError> {
        self.change_relay(key, RelayEdit::Policy(policy)).await
    }

    async fn change_relay(&self, key: &PeerKey, edit: RelayEdit) -> Result<(), RelaySettingsError> {
        let ctx = &self.inner;
        let options = ctx
            .options
            .relay
            .as_ref()
            .ok_or(RelaySettingsError::NotAvailable)?;
        if key == ctx.key()
            || key == ctx.options.transport.self_key()
            || key.canonical_text().is_err()
        {
            return Err(RelaySettingsError::Refused("invalid relay key"));
        }
        let state = ctx.state.lock().await;
        let stored = settings::load(ctx.options.store.as_ref()).await?;
        let mut relays = configured(options, stored.relays);
        let index = relays.iter().position(|relay| &relay.key == key);
        match (index, edit) {
            (Some(index), RelayEdit::Policy(policy)) if relays[index].policy != policy => {
                relays[index].policy = policy
            }
            (None, RelayEdit::Policy(_)) => {
                return Err(RelaySettingsError::Refused("unknown relay"))
            }
            (Some(index), RelayEdit::Remove) => {
                relays.remove(index);
            }
            (None, RelayEdit::Add) => relays.push(RelayConnection {
                key: key.clone(),
                policy: RelayUse::Use,
            }),
            _ => return Ok(()),
        }
        settings::save_changes(
            ctx,
            &[settings::Change::Relays(relays)],
            ctx.options.clock.now(),
        )
        .await?;
        drop(state);
        ctx.changed();
        Ok(())
    }

    /// holding policy syncs with siblings; the relay list itself does not.
    pub async fn set_relay_holding(
        &self,
        hold_for: RelayHoldFor,
    ) -> Result<(), RelaySettingsError> {
        let ctx = &self.inner;
        let options = ctx
            .options
            .relay
            .as_ref()
            .ok_or(RelaySettingsError::NotAvailable)?;
        let state = ctx.state.lock().await;
        let mut holding = SyncedRelayHolding::from(&holding_policy(ctx, options).await?);
        if holding.hold_for == hold_for {
            return Ok(());
        }
        holding.hold_for = hold_for;
        ctx.write_synced_setting(
            "relay_policy",
            serde_json::to_value(holding).map_err(PeerError::from)?,
        )
        .await?;
        drop(state);
        ctx.changed();
        Ok(())
    }
}
