use async_trait::async_trait;

use super::{
    inbox_deterministic_id, InboxError, InboxItemDelivery, InboxOffer, InboxStoreError,
    ShareRecipient,
};
use crate::acl::Role;
use crate::identity::PeerKey;
use crate::knock::StrongAssertion;
use crate::record::RecordBody;

fn validate_offer(
    offer: &InboxOffer,
    assertion: Option<&StrongAssertion>,
) -> Result<(), ShareError> {
    match offer {
        InboxOffer::Resource { resource, role, .. } => {
            if resource.is_empty() || *role == Role::Root {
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboxDeliveryError {
    InvalidItem,
    TooLarge,
    UnsupportedFeature,
    TransportUnavailable,
    Serialization,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeliveryReport {
    pub delivered: Vec<PeerKey>,
    pub deferred: Vec<PeerKey>,
    pub failed: Vec<(PeerKey, InboxDeliveryError)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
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

// public signature; a params struct is listed for a later api change.
#[allow(clippy::too_many_arguments)]
pub async fn send_share(
    input: &SendShareInput,
    sender: &PeerKey,
    source_item_id: &str,
    share_policy: &SharePolicy,
    now: i64,
    assertion: Option<&StrongAssertion>,
    app: &dyn ShareApp,
    delivery: &dyn InboxDeliveryPort,
) -> Result<SendShareOutput, ShareError> {
    if source_item_id.is_empty() || app.app_id().is_empty() {
        return Err(ShareError::InvalidRecipient);
    }
    if sender.canonical_text().is_err() {
        return Err(ShareError::InvalidRecipient);
    }
    if share_policy.max_recipients() > 50 || share_policy.default_expiry_days() > 30 {
        return Err(ShareError::TooManyRecipients);
    }
    if !(0..=9_007_199_254_740_991).contains(&now) {
        return Err(ShareError::Expired);
    }
    if input
        .expires_at
        .is_some_and(|expires| !(0..=9_007_199_254_740_991).contains(&expires))
    {
        return Err(ShareError::Expired);
    }
    if let Some(offer) = &input.offer {
        validate_offer(offer, assertion)?;
    }
    let default_ms = i64::from(share_policy.default_expiry_days())
        .checked_mul(24 * 60 * 60 * 1000)
        .ok_or(ShareError::Expired)?;
    let default_deadline = now.checked_add(default_ms).ok_or(ShareError::Expired)?;
    let expires_at = match input.expires_at {
        Some(requested) => requested.min(default_deadline),
        None => default_deadline,
    };
    if expires_at < now || expires_at > 9_007_199_254_740_991 {
        return Err(ShareError::Expired);
    }
    let mut probe = InboxItemDelivery {
        source_item_id: source_item_id.to_owned(),
        kind: "share".to_owned(),
        app: app.app_id().to_owned(),
        from: sender.clone(),
        to: vec![],
        summary: input.summary.clone(),
        offer: input.offer.clone(),
        open: input.open.clone(),
        actions: vec![],
        expires_at,
        ext: crate::record::Ext::new(),
        extra: crate::record::Extra::new(),
    };
    super::InboxItemBody::from_delivery(&probe)
        .validate()
        .map_err(|_| ShareError::InvalidOffer)?;

    let resolved = app.resolve_recipients(&input.recipients).await?;
    let mut recipient_pairs = Vec::<(String, PeerKey)>::new();
    for recipient in resolved {
        let canonical = recipient
            .canonical_text()
            .map_err(|_| ShareError::InvalidRecipient)?;
        let parsed = PeerKey::parse(&canonical).map_err(|_| ShareError::InvalidRecipient)?;
        recipient_pairs.push((canonical, parsed));
    }
    recipient_pairs.sort_by(|left, right| left.0.cmp(&right.0));
    recipient_pairs.dedup_by(|left, right| left.0 == right.0);
    let recipients = recipient_pairs
        .into_iter()
        .map(|(_, recipient)| recipient)
        .collect::<Vec<_>>();
    if recipients.len() > share_policy.max_recipients() as usize || recipients.len() > 50 {
        return Err(ShareError::TooManyRecipients);
    }
    let prepared_offer = if let Some(offer) = &input.offer {
        let prepared = app
            .prepare_offer(offer, &recipients, now, assertion)
            .await?
            .offer;
        validate_offer(&prepared, assertion)?;
        if !offer_within_request(offer, &prepared) {
            return Err(ShareError::InvalidOffer);
        }
        Some(prepared)
    } else {
        None
    };
    probe.offer = prepared_offer.clone();
    super::InboxItemBody::from_delivery(&probe)
        .validate()
        .map_err(|_| ShareError::InvalidOffer)?;

    let kind = if matches!(prepared_offer, Some(InboxOffer::Group { .. })) {
        "group-invite"
    } else {
        "share"
    };
    let item_id =
        inbox_deterministic_id(sender, kind, source_item_id).map_err(|error| match error {
            InboxError::InvalidItem => ShareError::InvalidRecipient,
            _ => ShareError::InvalidRecipient,
        })?;

    let mut report = DeliveryReport::default();
    for recipient in recipients {
        let message = InboxItemDelivery {
            source_item_id: source_item_id.to_owned(),
            kind: kind.to_owned(),
            app: app.app_id().to_owned(),
            from: sender.clone(),
            to: vec![recipient.clone()],
            summary: input.summary.clone(),
            offer: prepared_offer.clone(),
            open: input.open.clone(),
            actions: if prepared_offer.is_some() {
                vec![
                    super::InboxAction::Accept,
                    super::InboxAction::Decline,
                    super::InboxAction::Dismiss,
                    super::InboxAction::Open,
                ]
            } else {
                vec![super::InboxAction::Dismiss, super::InboxAction::Open]
            },
            expires_at,
            ext: crate::record::Ext::new(),
            extra: crate::record::Extra::new(),
        };
        match delivery.deliver(&message, &recipient).await {
            Ok(DeliveryStatus::Delivered) => report.delivered.push(recipient),
            Ok(DeliveryStatus::Deferred) => report.deferred.push(recipient),
            Err(error) => report.failed.push((recipient, error)),
        }
    }

    Ok(SendShareOutput {
        item_id,
        recipient_count: report.delivered.len() as u32
            + report.deferred.len() as u32
            + report.failed.len() as u32,
        expires_at,
        delivery: report,
    })
}

// public signature; a params struct is listed for a later api change.
#[allow(clippy::too_many_arguments)]
pub async fn send_group_invite(
    input: &SendShareInput,
    sender: &PeerKey,
    source_item_id: &str,
    share_policy: &SharePolicy,
    now: i64,
    assertion: Option<&StrongAssertion>,
    app: &dyn ShareApp,
    delivery: &dyn InboxDeliveryPort,
) -> Result<SendShareOutput, ShareError> {
    if !matches!(input.offer, Some(InboxOffer::Group { .. })) {
        return Err(ShareError::InvalidOffer);
    }
    send_share(
        input,
        sender,
        source_item_id,
        share_policy,
        now,
        assertion,
        app,
        delivery,
    )
    .await
}

pub async fn deliver_to_resource_admins(
    resource: &str,
    item: &InboxItemDelivery,
    admins: &[PeerKey],
    port: &dyn InboxDeliveryPort,
) -> Result<DeliveryReport, InboxDeliveryError> {
    if resource.is_empty()
        || item.source_item_id.is_empty()
        || item.kind.is_empty()
        || item.app.is_empty()
        || item.from.canonical_text().is_err()
        || item.summary.title.is_empty()
        || item.expires_at < 0
        || item.expires_at > 9_007_199_254_740_991
    {
        return Err(InboxDeliveryError::InvalidItem);
    }
    let envelope = crate::record::Envelope::new(item.source_item_id.clone(), 0)
        .map_err(|_| InboxDeliveryError::InvalidItem)?;
    let mut record = super::InboxItem::new(envelope, super::InboxItemBody::from_delivery(item))
        .map_err(|_| InboxDeliveryError::InvalidItem)?;
    record.ext = item.ext.clone();
    record.extra = item.extra.clone();
    record
        .validate()
        .map_err(|_| InboxDeliveryError::InvalidItem)?;
    let mut seen = std::collections::BTreeSet::new();
    let mut recipients = Vec::new();
    for admin in admins {
        let canonical = admin
            .canonical_text()
            .map_err(|_| InboxDeliveryError::InvalidItem)?;
        if !seen.insert(canonical.clone()) {
            continue;
        }
        let recipient = PeerKey::parse(&canonical).map_err(|_| InboxDeliveryError::InvalidItem)?;
        recipients.push(recipient);
    }
    let mut report = DeliveryReport::default();
    for recipient in recipients {
        let mut recipient_item = item.clone();
        recipient_item.to = vec![recipient.clone()];
        match port.deliver(&recipient_item, &recipient).await {
            Ok(DeliveryStatus::Delivered) => report.delivered.push(recipient.clone()),
            Ok(DeliveryStatus::Deferred) => report.deferred.push(recipient.clone()),
            Err(error) => report.failed.push((recipient.clone(), error)),
        }
    }
    Ok(report)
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
