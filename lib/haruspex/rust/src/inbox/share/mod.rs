//! share policy, inputs, outputs, errors, and the app and delivery ports.

use async_trait::async_trait;

use super::{InboxItemDelivery, InboxOffer, InboxStoreError, ShareRecipient};
use crate::acl::Role;
use crate::identity::PeerKey;
use crate::knock::StrongAssertion;

mod send;

pub use send::{deliver_to_resource_admins, send_group_invite, send_share};

fn validate_offer(
    offer: &InboxOffer,
    assertion: Option<&StrongAssertion>,
) -> Result<(), ShareError> {
    match offer {
        InboxOffer::Resource { resource, role, .. } => {
            if resource.is_empty() || !role.is_assignable() {
                return Err(ShareError::InvalidOffer);
            }
            if *role == Role::Admin && assertion.is_none() {
                return Err(ShareError::StrongAssertionRequired);
            }
        }
        InboxOffer::Group { group, .. } if group.is_empty() => {
            return Err(ShareError::InvalidOffer)
        }
        InboxOffer::Group { .. } => {}
    }
    Ok(())
}

fn offer_within_request(requested: &InboxOffer, prepared: &InboxOffer) -> bool {
    match (requested, prepared) {
        (
            InboxOffer::Resource {
                resource: expected,
                role: maximum,
                ..
            },
            InboxOffer::Resource { resource, role, .. },
        ) => resource == expected && role <= maximum,
        (
            InboxOffer::Group {
                group: expected, ..
            },
            InboxOffer::Group { group, .. },
        ) => group == expected,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SharePolicy {
    max_recipients: u32,
    default_expiry_days: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharePolicyValidationError {
    MaxRecipientsAboveCeiling,
    DefaultExpiryDaysAboveCeiling,
}

impl SharePolicy {
    pub fn default_policy() -> Self {
        Self {
            max_recipients: 50,
            default_expiry_days: 30,
        }
    }

    pub fn new(
        max_recipients: u32,
        default_expiry_days: u32,
    ) -> Result<Self, SharePolicyValidationError> {
        if max_recipients > 50 {
            return Err(SharePolicyValidationError::MaxRecipientsAboveCeiling);
        }
        if default_expiry_days > 30 {
            return Err(SharePolicyValidationError::DefaultExpiryDaysAboveCeiling);
        }
        Ok(Self {
            max_recipients,
            default_expiry_days,
        })
    }

    pub fn max_recipients(&self) -> u32 {
        self.max_recipients
    }

    pub fn default_expiry_days(&self) -> u32 {
        self.default_expiry_days
    }
}

impl Default for SharePolicy {
    fn default() -> Self {
        SharePolicy::default_policy()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SendShareInput {
    pub recipients: Vec<ShareRecipient>,
    pub summary: super::InboxSummary,
    pub open: Vec<super::OpenLink>,
    pub offer: Option<InboxOffer>,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryStatus {
    Delivered,
    Deferred,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum InboxDeliveryError {
    InvalidItem,
    TooLarge,
    UnsupportedFeature,
    TransportUnavailable,
    Serialization,
    Expired,
    NotAFriend,
    ReceiveFailed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct DeliveryReport {
    pub delivered: Vec<PeerKey>,
    pub deferred: Vec<PeerKey>,
    #[serde(serialize_with = "serialize_failures")]
    pub failed: Vec<(PeerKey, InboxDeliveryError)>,
}

fn serialize_failures<S: serde::Serializer>(
    entries: &[(PeerKey, InboxDeliveryError)],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(serde::Serialize)]
    struct Failure<'a> {
        peer: &'a PeerKey,
        error: &'a InboxDeliveryError,
    }
    serializer.collect_seq(entries.iter().map(|(peer, error)| Failure { peer, error }))
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendShareOutput {
    pub item_id: String,
    pub recipient_count: u32,
    pub expires_at: i64,
    pub delivery: DeliveryReport,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreparedOffer {
    pub offer: InboxOffer,
    pub receipt: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ShareError {
    InvalidRecipient,
    InvalidOffer,
    NotFriend,
    GroupUnavailable,
    TooManyRecipients,
    OfferCreationFailed,
    RoleExceedsSender,
    StrongAssertionRequired,
    Expired,
    Store(InboxStoreError),
    Delivery(InboxDeliveryError),
}

#[async_trait]
pub trait ShareApp: Send + Sync {
    fn app_id(&self) -> &str;
    async fn resolve_recipients(
        &self,
        selected: &[ShareRecipient],
    ) -> Result<Vec<PeerKey>, ShareError>;
    async fn prepare_offer(
        &self,
        offer: &InboxOffer,
        recipients: &[PeerKey],
        now: i64,
        assertion: Option<&StrongAssertion>,
    ) -> Result<PreparedOffer, ShareError>;
}

#[async_trait]
pub trait InboxDeliveryPort: Send + Sync {
    async fn deliver(
        &self,
        item: &InboxItemDelivery,
        recipient: &PeerKey,
    ) -> Result<DeliveryStatus, InboxDeliveryError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offer_preparation_cannot_widen_or_change_the_requested_target() {
        let viewer = InboxOffer::resource("resource-1", Role::Viewer);
        let member = InboxOffer::resource("resource-1", Role::Member);
        assert!(offer_within_request(&member, &viewer));
        assert!(!offer_within_request(&viewer, &member));
        assert!(!offer_within_request(
            &viewer,
            &InboxOffer::resource("resource-2", Role::Viewer)
        ));
        assert!(!offer_within_request(
            &InboxOffer::group("group-1"),
            &InboxOffer::group("group-2")
        ));
        assert_eq!(
            validate_offer(&InboxOffer::resource("resource-1", Role::Root), None),
            Err(ShareError::InvalidOffer)
        );
        assert_eq!(
            validate_offer(&InboxOffer::resource("resource-1", Role::Admin), None),
            Err(ShareError::StrongAssertionRequired)
        );
    }
}
