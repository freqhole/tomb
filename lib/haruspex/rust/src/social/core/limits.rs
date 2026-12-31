//! how much of each social collection one identity keeps, in one table. an app moves a value
//! through `PeerOptions::limits`, and `SocialLimits::resolve` keeps it between the policy floor
//! and ceiling. the ceilings that equal a record bound (group members, pending invites, tags per
//! friend) are also what a stored or synced record may hold, so raising one is a record change,
//! not a policy change.
//!
//! | limit               | default | floor | ceiling | where it comes from                                            |
//! | ------------------- | ------- | ----- | ------- | -------------------------------------------------------------- |
//! | friends             | 1000    | 1     | 5000    | decision taken; ceiling is the device link bundle (5000 edges) |
//! | groups              | 64      | 1     | 256     | the group limit; groups owned plus groups joined               |
//! | groupMembers        | 256     | 1     | 256     | members plus pending invites of one owned group (record)       |
//! | pendingInvites      | 32      | 1     | 32      | invites sent from owned groups and unanswered (record)         |
//! | pendingRequests     | 100     | 1     | 1000    | the pending request cap; past it the oldest is ignored         |
//! | tagsPerFriend       | 16      | 1     | 16      | tags on one friend (record)                                    |
//! | tags                | 64      | 1     | 256     | decision taken; distinct tags over all friends                 |
//! | inboxItems          | 500     | 1     | 5000    | decision taken; not enforced until the inbox joins the peer    |
//! | shares              | 200     | 1     | 1000    | recipients per draft, also bounded by the share policy          |
//! | notificationDisplay | 99      | 9     | 999     | the badge count cap: a larger count shows as "99+"             |
//! | chatText            | 4000    | 1     | 4000    | characters in one chat message (record)                        |
//! | chatPending         | 200     | 1     | 200     | chat messages queued unsent in one thread                      |
//! | chatThreads         | 1000    | 1     | 5000    | chat threads kept; the same numbers as friends                 |
//! | resolvedRequestRetentionDays | 90 | 1 | 3650 | days resolved requests remain in history |
//! | ignoredIdentityRetentionDays | 365 | 1 | 3650 | days a requester stays ignored |
//! | outboxPending        | 500     | 1     | 500     | waiting requests; a friend's first one is outside it          |
//! | outboxPerTarget      | 50      | 1     | 50      | local requests waiting on one target identity                 |
//! | receivedInvites      | 32      | 1     | 256     | group invitations received and not answered                   |

use serde::Serialize;
use zod_gen_derive::ZodSchema;

/// one row of the table: (name, default, floor, ceiling).
const TABLE: [(SocialLimitName, usize, usize, usize); 18] = [
    (SocialLimitName::Friends, 1000, 1, 5000),
    (SocialLimitName::Groups, 64, 1, 256),
    (SocialLimitName::GroupMembers, 256, 1, 256),
    (SocialLimitName::PendingInvites, 32, 1, 32),
    (SocialLimitName::PendingRequests, 100, 1, 1000),
    (SocialLimitName::TagsPerFriend, 16, 1, 16),
    (SocialLimitName::Tags, 64, 1, 256),
    (SocialLimitName::InboxItems, 500, 1, 5000),
    (SocialLimitName::Shares, 200, 1, 1000),
    (SocialLimitName::NotificationDisplay, 99, 9, 999),
    (SocialLimitName::ChatText, 4000, 1, 4000),
    (SocialLimitName::ChatPending, 200, 1, 200),
    (SocialLimitName::ChatThreads, 1000, 1, 5000),
    (SocialLimitName::ResolvedRequestRetentionDays, 90, 1, 3650),
    (SocialLimitName::IgnoredIdentityRetentionDays, 365, 1, 3650),
    (SocialLimitName::OutboxPending, 500, 1, 500),
    (SocialLimitName::OutboxPerTarget, 50, 1, 50),
    (SocialLimitName::ReceivedInvites, 32, 1, 256),
];

/// the record bounds: no limit may raise these, and stored or synced records are held to them.
pub(crate) const MAX_GROUP_MEMBERS: usize = TABLE[2].3;
pub(crate) const MAX_PENDING_INVITES: usize = TABLE[3].3;
pub(crate) const MAX_TAGS_PER_FRIEND: usize = TABLE[5].3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, ZodSchema)]
#[non_exhaustive]
pub enum SocialLimitName {
    #[serde(rename = "friends")]
    Friends,
    #[serde(rename = "groups")]
    Groups,
    #[serde(rename = "groupMembers")]
    GroupMembers,
    #[serde(rename = "pendingInvites")]
    PendingInvites,
    #[serde(rename = "pendingRequests")]
    PendingRequests,
    #[serde(rename = "tagsPerFriend")]
    TagsPerFriend,
    #[serde(rename = "tags")]
    Tags,
    #[serde(rename = "inboxItems")]
    InboxItems,
    #[serde(rename = "shares")]
    Shares,
    #[serde(rename = "notificationDisplay")]
    NotificationDisplay,
    #[serde(rename = "chatText")]
    ChatText,
    #[serde(rename = "chatPending")]
    ChatPending,
    #[serde(rename = "chatThreads")]
    ChatThreads,
    #[serde(rename = "resolvedRequestRetentionDays")]
    ResolvedRequestRetentionDays,
    #[serde(rename = "ignoredIdentityRetentionDays")]
    IgnoredIdentityRetentionDays,
    #[serde(rename = "outboxPending")]
    OutboxPending,
    #[serde(rename = "outboxPerTarget")]
    OutboxPerTarget,
    #[serde(rename = "receivedInvites")]
    ReceivedInvites,
}

impl SocialLimitName {
    pub const ALL: [Self; TABLE.len()] = [
        Self::Friends,
        Self::Groups,
        Self::GroupMembers,
        Self::PendingInvites,
        Self::PendingRequests,
        Self::TagsPerFriend,
        Self::Tags,
        Self::InboxItems,
        Self::Shares,
        Self::NotificationDisplay,
        Self::ChatText,
        Self::ChatPending,
        Self::ChatThreads,
        Self::ResolvedRequestRetentionDays,
        Self::IgnoredIdentityRetentionDays,
        Self::OutboxPending,
        Self::OutboxPerTarget,
        Self::ReceivedInvites,
    ];

    /// the camelCase wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Friends => "friends",
            Self::Groups => "groups",
            Self::GroupMembers => "groupMembers",
            Self::PendingInvites => "pendingInvites",
            Self::PendingRequests => "pendingRequests",
            Self::TagsPerFriend => "tagsPerFriend",
            Self::Tags => "tags",
            Self::InboxItems => "inboxItems",
            Self::Shares => "shares",
            Self::NotificationDisplay => "notificationDisplay",
            Self::ChatText => "chatText",
            Self::ChatPending => "chatPending",
            Self::ChatThreads => "chatThreads",
            Self::ResolvedRequestRetentionDays => "resolvedRequestRetentionDays",
            Self::IgnoredIdentityRetentionDays => "ignoredIdentityRetentionDays",
            Self::OutboxPending => "outboxPending",
            Self::OutboxPerTarget => "outboxPerTarget",
            Self::ReceivedInvites => "receivedInvites",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|limit| limit.as_str() == name)
    }

    fn row(self) -> (usize, usize, usize) {
        let (_, default, floor, ceiling) = TABLE[self as usize];
        (default, floor, ceiling)
    }

    pub fn default_value(self) -> usize {
        self.row().0
    }

    /// the policy floor and ceiling an app value is kept between.
    pub fn bounds(self) -> (usize, usize) {
        let (_, floor, ceiling) = self.row();
        (floor, ceiling)
    }
}

/// the limits in effect; build with `default` or `resolve`, read with `get`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct SocialLimits([usize; TABLE.len()]);

impl Default for SocialLimits {
    fn default() -> Self {
        Self(TABLE.map(|(_, default, _, _)| default))
    }
}

impl SocialLimits {
    /// the defaults with the app's values, each truncated and kept within its bounds; a value that
    /// is not finite is ignored.
    pub fn resolve(overrides: impl IntoIterator<Item = (SocialLimitName, f64)>) -> Self {
        let mut limits = Self::default();
        for (name, value) in overrides {
            if value.is_finite() {
                let (floor, ceiling) = name.bounds();
                // `as` saturates, so a huge or negative value lands on a bound after the clamp.
                limits.0[name as usize] = (value.trunc().max(0.0) as usize).clamp(floor, ceiling);
            }
        }
        limits
    }

    pub fn get(&self, name: SocialLimitName) -> usize {
        self.0[name as usize]
    }

    /// a `limit_reached` failure when `current` already uses the whole limit.
    pub fn check(&self, limit: SocialLimitName, current: usize) -> Result<(), LimitReached> {
        let max = self.get(limit);
        if current < max {
            Ok(())
        } else {
            Err(LimitReached {
                limit,
                max,
                current,
            })
        }
    }
}

impl Serialize for SocialLimits {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(
            SocialLimitName::ALL
                .into_iter()
                .map(|name| (name.as_str(), self.get(name))),
        )
    }
}

/// the current size of each collection the peer enforces a limit on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SocialLimitCounts {
    pub friends: usize,
    pub groups: usize,
    pub pending_invites: usize,
    pub received_invites: usize,
    pub pending_requests: usize,
    pub tags: usize,
}

impl SocialLimitCounts {
    pub fn new(
        friends: usize,
        groups: usize,
        pending_invites: usize,
        received_invites: usize,
        pending_requests: usize,
        tags: usize,
    ) -> Self {
        Self {
            friends,
            groups,
            pending_invites,
            received_invites,
            pending_requests,
            tags,
        }
    }
}

/// a command that would grow a collection past its limit; nothing was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("{} limit reached ({current} of {max})", .limit.as_str())]
#[non_exhaustive]
pub struct LimitReached {
    pub limit: SocialLimitName,
    pub max: usize,
    pub current: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_truncates_then_clamps_and_ignores_non_finite() {
        let limits = SocialLimits::resolve([
            (SocialLimitName::Groups, 0.0),
            (SocialLimitName::Friends, 999_999.0),
            (SocialLimitName::NotificationDisplay, 1.0),
            (SocialLimitName::Tags, 2.9),
            (SocialLimitName::Shares, -5.0),
            (SocialLimitName::InboxItems, f64::NAN),
            (SocialLimitName::PendingRequests, f64::INFINITY),
        ]);
        let get = |name| limits.get(name);
        assert_eq!(get(SocialLimitName::Groups), 1);
        assert_eq!(get(SocialLimitName::Friends), 5000);
        assert_eq!(get(SocialLimitName::NotificationDisplay), 9);
        assert_eq!(get(SocialLimitName::Tags), 2);
        assert_eq!(get(SocialLimitName::Shares), 1);
        assert_eq!(get(SocialLimitName::InboxItems), 500);
        assert_eq!(get(SocialLimitName::PendingRequests), 100);
    }

    #[test]
    fn check_refuses_once_current_uses_the_whole_limit() {
        let limits = SocialLimits::resolve([(SocialLimitName::Friends, 2.0)]);
        assert!(limits.check(SocialLimitName::Friends, 1).is_ok());
        let refused = limits.check(SocialLimitName::Friends, 2).unwrap_err();
        assert_eq!(refused.to_string(), "friends limit reached (2 of 2)");
    }
}
