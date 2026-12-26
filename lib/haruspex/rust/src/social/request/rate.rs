//! rolling friend-request attempt accounting.

use super::super::UnixMillis;

const HOUR_MILLIS: i64 = 3_600_000;
const MAX_ATTEMPTS: usize = 5;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestRateDecision {
    pub allowed: bool,
    pub attempts: Vec<UnixMillis>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RequestRateError {
    #[error("request limit must be between 1 and 5 attempts per hour")]
    InvalidLimit,
}

/// records an attempt in a peer's rolling window, including a denied attempt.
///
/// callers must save the returned window in the same transaction as the
/// decision. the five latest attempts are sufficient for every permitted
/// limit. retained future timestamps are counted after a clock rollback.
pub fn record_friend_request_attempt(
    attempts: &[UnixMillis],
    now: UnixMillis,
    limit: u32,
) -> Result<RequestRateDecision, RequestRateError> {
    if !(1..=5).contains(&limit) {
        return Err(RequestRateError::InvalidLimit);
    }

    let cutoff = now.get() - HOUR_MILLIS;
    let mut retained = Vec::with_capacity(MAX_ATTEMPTS + 1);
    for attempt in attempts
        .iter()
        .copied()
        .filter(|attempt| attempt.get() > cutoff)
    {
        retained.push(attempt);
        retained.sort_unstable();
        if retained.len() > MAX_ATTEMPTS {
            retained.remove(0);
        }
    }
    let allowed = retained.len() < limit as usize;
    retained.push(now);
    retained.sort_unstable();
    if retained.len() > MAX_ATTEMPTS {
        retained.remove(0);
    }
    Ok(RequestRateDecision {
        allowed,
        attempts: retained,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    fn time(value: i64) -> UnixMillis {
        UnixMillis::new(value).unwrap()
    }

    #[test]
    fn matches_shared_rate_window_cases() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            attempts: Vec<UnixMillis>,
            now: UnixMillis,
            limit: u32,
            allowed: bool,
            result: Vec<UnixMillis>,
        }

        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../fixtures/record/social-rate.json"))
                .unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let result = record_friend_request_attempt(&case.attempts, case.now, case.limit)
                .unwrap_or_else(|error| panic!("{}: {error}", case.name));
            assert_eq!(result.allowed, case.allowed, "{}", case.name);
            assert_eq!(result.attempts, case.result, "{}", case.name);
        }
    }

    #[test]
    fn denied_attempts_count_and_the_boundary_expires() {
        let now = time(3_600_001);
        let attempts = [time(1), time(2), time(3), time(4), time(5), time(6)];
        let decision = record_friend_request_attempt(&attempts, now, 5).unwrap();
        assert!(!decision.allowed);
        assert_eq!(
            decision.attempts,
            vec![time(3), time(4), time(5), time(6), now]
        );
        let before_limit = record_friend_request_attempt(&attempts[..5], now, 5).unwrap();
        assert!(before_limit.allowed);
        assert_eq!(before_limit.attempts.len(), 5);
    }

    #[test]
    fn keeps_epoch_and_future_attempts_conservatively() {
        let decision = record_friend_request_attempt(&[time(0), time(101)], time(100), 2).unwrap();
        assert!(!decision.allowed);
        assert_eq!(decision.attempts, vec![time(0), time(100), time(101)]);
    }

    #[test]
    fn bounded_windows_match_full_history_across_limit_changes_and_clock_rollback() {
        let mut history = Vec::new();
        let mut bounded = Vec::new();
        for index in 0..1_600 {
            let now = time((index * 7919 % 8_000_000) as i64);
            let limit = (index % 5 + 1) as u32;
            history.retain(|attempt: &UnixMillis| attempt.get() > now.get() - HOUR_MILLIS);
            let expected = history.len() < limit as usize;
            history.push(now);
            let decision = record_friend_request_attempt(&bounded, now, limit).unwrap();
            assert_eq!(decision.allowed, expected, "attempt {index}");
            assert!(decision.attempts.len() <= MAX_ATTEMPTS);
            bounded = decision.attempts;
        }
    }

    #[test]
    fn rejects_limits_outside_policy_bounds() {
        for limit in [0, 6, u32::MAX] {
            assert_eq!(
                record_friend_request_attempt(&[], time(0), limit),
                Err(RequestRateError::InvalidLimit)
            );
        }
    }
}
