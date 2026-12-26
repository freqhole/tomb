use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use crate::{
    peer::{Cancel, Clock},
    social::UnixMillis,
};

struct State {
    now: UnixMillis,
    advance: u64,
    next_id: u64,
    pending: BTreeMap<(UnixMillis, u64), Timer>,
}

struct Timer {
    eligible_from: u64,
    run: Box<dyn FnOnce() + Send>,
}

/// a shared manual clock; advances are driven serially by the scenario.
#[derive(Clone)]
pub struct ManualClock(Arc<Mutex<State>>);

impl Default for ManualClock {
    fn default() -> Self {
        Self::new(UnixMillis::new(1_700_000_000_000).expect("valid scenario epoch"))
    }
}

impl ManualClock {
    pub fn new(now: UnixMillis) -> Self {
        Self(Arc::new(Mutex::new(State {
            now,
            advance: 0,
            next_id: 0,
            pending: BTreeMap::new(),
        })))
    }

    /// advances by milliseconds; a negative delta leaves the clock at its current time.
    pub fn advance(&self, ms: i64) -> Result<(), &'static str> {
        self.advance_to(UnixMillis::new(self.now().get().saturating_add(ms.max(0)))?);
        Ok(())
    }

    /// runs eligible callbacks in time order, preserving registration order for ties.
    pub fn advance_to(&self, at: UnixMillis) {
        let (target, advance) = {
            let mut state = self.0.lock().unwrap();
            state.advance += 1;
            (at.max(state.now), state.advance)
        };

        loop {
            let run = {
                let mut state = self.0.lock().unwrap();
                let next = state
                    .pending
                    .iter()
                    .take_while(|((at, _), _)| *at <= target)
                    .find(|(_, timer)| timer.eligible_from <= advance)
                    .map(|(key, _)| *key);
                let Some(key) = next else {
                    state.now = state.now.max(target);
                    break;
                };
                state.now = state.now.max(key.0);
                state.pending.remove(&key).unwrap().run
            };
            run();
        }
    }

    pub fn pending_count(&self) -> usize {
        self.0.lock().unwrap().pending.len()
    }
}

impl Clock for ManualClock {
    fn now(&self) -> UnixMillis {
        self.0.lock().unwrap().now
    }

    fn schedule(&self, at: UnixMillis, run: Box<dyn FnOnce() + Send>) -> Cancel {
        let key = {
            let mut state = self.0.lock().unwrap();
            let eligible_from = if at < state.now { state.advance + 1 } else { 0 };
            let key = (at, state.next_id);
            state.next_id += 1;
            state.pending.insert(key, Timer { eligible_from, run });
            key
        };
        let state = Arc::downgrade(&self.0);
        Cancel::new(move || {
            if let Some(state) = state.upgrade() {
                let removed = state.lock().unwrap().pending.remove(&key);
                drop(removed);
            }
        })
    }
}
