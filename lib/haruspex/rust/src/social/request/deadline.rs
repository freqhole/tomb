//! pure calculations for absolute friend-request deadlines.

use super::super::UnixMillis;
use thiserror::Error;

const MILLIS_PER_DAY: i64 = 86_400_000;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DeadlineError {
    #[error("ttl_days must be an integer from 1 through 60")]
    InvalidTtlDays { ttl_days: i64 },
    #[error("retention_days must be an integer from 1 through 60")]
    InvalidRetentionDays { retention_days: i64 },
    #[error("friend-request deadline exceeds the JavaScript safe-integer range")]
    Overflow,
}

fn checked_add_safe_millis(left: UnixMillis, right: i64) -> Result<UnixMillis, DeadlineError> {
    left.get()
        .checked_add(right)
        .filter(|value| *value <= super::super::MAX_UNIX_MILLIS)
        .and_then(|value| UnixMillis::new(value).ok())
        .ok_or(DeadlineError::Overflow)
}

/// calculates the absolute expiry of a friend request without consulting state or a clock.
///
/// an original send time determines a candidate expiry. a carried expiry, when present,
/// can only make that candidate earlier. without either value, the expiry is based on `now`.
/// an existing persisted deadline is always preserved when it is earlier.
pub fn calculate_friend_request_deadline(
    now: UnixMillis,
    original_sent_at: Option<UnixMillis>,
    carried_expires_at: Option<UnixMillis>,
    existing_deadline: Option<UnixMillis>,
    ttl_days: i64,
) -> Result<UnixMillis, DeadlineError> {
    if !(1..=60).contains(&ttl_days) {
        return Err(DeadlineError::InvalidTtlDays { ttl_days });
    }

    let ttl_millis = ttl_days * MILLIS_PER_DAY;
    let sent_deadline = original_sent_at
        .map(|sent_at| checked_add_safe_millis(sent_at, ttl_millis))
        .transpose()?;

    let candidate = match (sent_deadline, carried_expires_at) {
        (Some(sent), Some(carried)) => sent.min(carried),
        (Some(sent), None) => sent,
        (None, Some(carried)) => carried,
        (None, None) => checked_add_safe_millis(now, ttl_millis)?,
    };

    Ok(existing_deadline.map_or(candidate, |existing| candidate.min(existing)))
}

/// retains a friend-request outcome beyond both resolution and request expiry.
pub fn calculate_friend_outcome_deadline(
    now: UnixMillis,
    request_deadline: Option<UnixMillis>,
    retention_days: i64,
) -> Result<UnixMillis, DeadlineError> {
    if !(1..=60).contains(&retention_days) {
        return Err(DeadlineError::InvalidRetentionDays { retention_days });
    }

    let start = request_deadline.map_or(now, |deadline| deadline.max(now));
    checked_add_safe_millis(start, retention_days * MILLIS_PER_DAY)
}

#[cfg(test)]
mod tests {
    use super::{
        calculate_friend_outcome_deadline, calculate_friend_request_deadline, DeadlineError,
    };
    use crate::social::{UnixMillis, MAX_UNIX_MILLIS};

    const DAY: i64 = 86_400_000;

    fn millis(value: i64) -> UnixMillis {
        UnixMillis::new(value).unwrap()
    }

    #[test]
    fn computes_deadline_from_each_source_combination() {
        assert_eq!(
            calculate_friend_request_deadline(millis(100), Some(millis(0)), None, None, 1).unwrap(),
            millis(DAY)
        );
        assert_eq!(
            calculate_friend_request_deadline(millis(100), None, Some(millis(50)), None, 1)
                .unwrap(),
            millis(50)
        );
        assert_eq!(
            calculate_friend_request_deadline(
                millis(100),
                Some(millis(0)),
                Some(millis(DAY + 1)),
                None,
                1
            )
            .unwrap(),
            millis(DAY)
        );
        assert_eq!(
            calculate_friend_request_deadline(millis(100), None, None, None, 1).unwrap(),
            millis(100 + DAY)
        );
        assert_eq!(
            calculate_friend_request_deadline(
                millis(100),
                Some(millis(0)),
                Some(millis(DAY + 1)),
                Some(millis(DAY - 1)),
                1
            )
            .unwrap(),
            millis(DAY - 1)
        );
    }

    #[test]
    fn keeps_earlier_persisted_deadline_and_preserves_exact_equality() {
        let equal_deadline = millis(DAY);
        assert_eq!(
            calculate_friend_request_deadline(
                millis(0),
                Some(millis(0)),
                Some(equal_deadline),
                Some(equal_deadline),
                1
            )
            .unwrap(),
            equal_deadline
        );
        assert_eq!(
            calculate_friend_request_deadline(
                millis(0),
                Some(millis(0)),
                None,
                Some(millis(DAY - 1)),
                1
            )
            .unwrap(),
            millis(DAY - 1)
        );
    }

    #[test]
    fn accepts_zero_and_both_ttl_endpoints() {
        assert_eq!(
            calculate_friend_request_deadline(millis(0), None, None, None, 1).unwrap(),
            millis(DAY)
        );
        assert_eq!(
            calculate_friend_request_deadline(millis(0), None, None, None, 60).unwrap(),
            millis(DAY * 60)
        );
        assert_eq!(
            calculate_friend_request_deadline(
                millis(0),
                None,
                Some(millis(MAX_UNIX_MILLIS)),
                None,
                1
            )
            .unwrap(),
            millis(MAX_UNIX_MILLIS)
        );
    }

    #[test]
    fn reports_addition_overflow() {
        assert_eq!(
            calculate_friend_request_deadline(
                millis(MAX_UNIX_MILLIS - DAY + 1),
                None,
                None,
                None,
                1
            ),
            Err(DeadlineError::Overflow)
        );
        assert_eq!(
            calculate_friend_request_deadline(
                millis(0),
                Some(millis(MAX_UNIX_MILLIS - DAY + 1)),
                Some(millis(0)),
                None,
                1
            ),
            Err(DeadlineError::Overflow)
        );
    }

    #[test]
    fn rejects_ttls_outside_the_supported_range() {
        for ttl_days in [-1, 0, 61] {
            assert_eq!(
                calculate_friend_request_deadline(millis(0), None, None, None, ttl_days),
                Err(DeadlineError::InvalidTtlDays { ttl_days })
            );
        }
    }

    #[test]
    fn outcome_retention_starts_at_the_later_deadline_or_resolution() {
        assert_eq!(
            calculate_friend_outcome_deadline(millis(100), Some(millis(200)), 1).unwrap(),
            millis(200 + DAY)
        );
        assert_eq!(
            calculate_friend_outcome_deadline(millis(200), Some(millis(100)), 60).unwrap(),
            millis(200 + DAY * 60)
        );
        assert_eq!(
            calculate_friend_outcome_deadline(millis(100), None, 1).unwrap(),
            millis(100 + DAY)
        );
    }

    #[test]
    fn outcome_retention_rejects_invalid_periods_and_overflow() {
        assert_eq!(
            calculate_friend_outcome_deadline(millis(MAX_UNIX_MILLIS - DAY), None, 1).unwrap(),
            millis(MAX_UNIX_MILLIS)
        );
        for retention_days in [0, 61] {
            assert_eq!(
                calculate_friend_outcome_deadline(millis(0), None, retention_days),
                Err(DeadlineError::InvalidRetentionDays { retention_days })
            );
        }
        assert_eq!(
            calculate_friend_outcome_deadline(millis(0), Some(millis(MAX_UNIX_MILLIS)), 1),
            Err(DeadlineError::Overflow)
        );
    }
}
