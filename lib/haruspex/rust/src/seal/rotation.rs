//! when a thread's keys must change, as a pure function of data: no clock, no randomness, no io.
//! three rotations share one idea, "replace the keys the thread depends on, keeping the members":
//! an **update** (a device replaces its leaf keys; routine), a **re-key** (the thread moves to a
//! new suite or wire generation; policy or a library change), and, outside this file, replacing
//! tickets as they expire.

use super::model::ThreadMeta;
use super::suite::{self, SuiteStatus};

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct RotationPolicy {
    /// a thread older than this since its last update gets an update.
    pub update_every_ms: u64,
    /// move threads that are not on the current suite to it (off keeps a supported suite as is).
    pub follow_current: bool,
}

impl RotationPolicy {
    pub fn new(update_every_ms: u64, follow_current: bool) -> Self {
        Self {
            update_every_ms,
            follow_current,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RotationPlan {
    Keep,
    Update,
    /// move to this suite.
    Rekey {
        to: &'static str,
    },
}

/// `library` is the library this build runs on (`suite::LIBRARY`).
pub fn plan_rotation(
    meta: &ThreadMeta,
    policy: &RotationPolicy,
    library: &str,
    now: u64,
) -> RotationPlan {
    if meta.superseded_by.is_some() {
        return RotationPlan::Keep;
    }
    let current = suite::current().id;
    let retired =
        suite::lookup(&meta.suite).map_or(true, |suite| suite.status == SuiteStatus::Retired);
    let stale_library = meta.library != library;
    let off_current = policy.follow_current && meta.suite != current;
    if retired || stale_library || off_current {
        return RotationPlan::Rekey { to: current };
    }
    if now.saturating_sub(meta.rotated_at.max(meta.created_at)) >= policy.update_every_ms {
        return RotationPlan::Update;
    }
    RotationPlan::Keep
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86_400_000;

    fn meta(suite: &str, library: &str) -> ThreadMeta {
        ThreadMeta::new(b"t", suite, library, 0)
    }

    #[test]
    fn a_fresh_thread_on_the_current_suite_is_kept() {
        let plan = plan_rotation(
            &meta("mls-pq-1", suite::LIBRARY),
            &RotationPolicy::new(7 * DAY, true),
            suite::LIBRARY,
            DAY,
        );
        assert_eq!(plan, RotationPlan::Keep);
    }

    #[test]
    fn an_old_thread_gets_an_update() {
        let plan = plan_rotation(
            &meta("mls-pq-1", suite::LIBRARY),
            &RotationPolicy::new(7 * DAY, true),
            suite::LIBRARY,
            8 * DAY,
        );
        assert_eq!(plan, RotationPlan::Update);
    }

    #[test]
    fn a_thread_off_the_current_suite_is_rekeyed_only_when_the_policy_follows() {
        let classical = meta("mls-1", suite::LIBRARY);
        assert_eq!(
            plan_rotation(
                &classical,
                &RotationPolicy::new(7 * DAY, true),
                suite::LIBRARY,
                DAY
            ),
            RotationPlan::Rekey { to: "mls-pq-1" }
        );
        assert_eq!(
            plan_rotation(
                &classical,
                &RotationPolicy::new(7 * DAY, false),
                suite::LIBRARY,
                DAY
            ),
            RotationPlan::Keep
        );
    }

    #[test]
    fn a_thread_made_by_another_library_generation_is_rekeyed() {
        let plan = plan_rotation(
            &meta("mls-pq-1", "openmls-0.9.0"),
            &RotationPolicy::new(7 * DAY, false),
            suite::LIBRARY,
            DAY,
        );
        assert_eq!(plan, RotationPlan::Rekey { to: "mls-pq-1" });
    }

    #[test]
    fn an_unknown_suite_is_rekeyed_and_a_superseded_thread_is_left_alone() {
        let policy = RotationPolicy::new(7 * DAY, false);
        assert_eq!(
            plan_rotation(&meta("mls-9", suite::LIBRARY), &policy, suite::LIBRARY, DAY),
            RotationPlan::Rekey { to: "mls-pq-1" }
        );
        let mut done = meta("mls-1", suite::LIBRARY);
        done.superseded_by = Some(b"next".to_vec());
        assert_eq!(
            plan_rotation(
                &done,
                &RotationPolicy::new(7 * DAY, true),
                suite::LIBRARY,
                99 * DAY
            ),
            RotationPlan::Keep
        );
    }
}
