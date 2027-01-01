use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::{
    runtime::Handle,
    time::{sleep_until, Instant},
};

use crate::{
    peer::{Cancel, Clock},
    social::UnixMillis,
};

/// a system clock backed by wall time and Tokio timers.
///
/// create this while a Tokio runtime is entered; it captures that runtime's handle.
#[derive(Clone)]
pub struct SystemClock {
    runtime: Handle,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            runtime: Handle::current(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> UnixMillis {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is before the Unix epoch")
            .as_millis();
        let millis = i64::try_from(millis).expect("system time exceeds the UnixMillis range");
        UnixMillis::new(millis).expect("system time exceeds the UnixMillis range")
    }

    fn schedule(&self, at: UnixMillis, run: Box<dyn FnOnce() + Send>) -> Cancel {
        let delay = at.get().saturating_sub(self.now().get()).max(0) as u64;
        let deadline = Instant::now() + Duration::from_millis(delay);
        let abort = self
            .runtime
            .spawn(async move {
                if delay > 0 {
                    sleep_until(deadline).await;
                }
                run();
            })
            .abort_handle();
        Cancel::new(move || abort.abort())
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
        time::Duration,
    };

    use crate::{peer::Clock, social::UnixMillis};

    use super::SystemClock;

    async fn wait_for_calls(calls: &AtomicUsize, expected: usize) {
        tokio::time::timeout(Duration::from_secs(1), async {
            while calls.load(Ordering::SeqCst) < expected {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn scheduled_callback_runs_once_after_the_delay() {
        let clock = SystemClock::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let callback_calls = Arc::clone(&calls);
        let at = UnixMillis::new(clock.now().get() + 10_000).unwrap();
        let _cancel = clock.schedule(
            at,
            Box::new(move || {
                callback_calls.fetch_add(1, Ordering::SeqCst);
            }),
        );

        tokio::time::advance(Duration::from_millis(9_000)).await;
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        tokio::time::advance(Duration::from_millis(1_000)).await;
        wait_for_calls(&calls, 1).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_prevents_the_callback() {
        let clock = SystemClock::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let callback_calls = Arc::clone(&calls);
        let at = UnixMillis::new(clock.now().get() + 100).unwrap();
        let cancel = clock.schedule(
            at,
            Box::new(move || {
                callback_calls.fetch_add(1, Ordering::SeqCst);
            }),
        );

        cancel.cancel();
        cancel.cancel();
        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn past_callback_runs_on_the_next_tick() {
        let clock = SystemClock::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let callback_calls = Arc::clone(&calls);
        let past = UnixMillis::new(clock.now().get() - 1).unwrap();
        let _cancel = clock.schedule(
            past,
            Box::new(move || {
                callback_calls.fetch_add(1, Ordering::SeqCst);
            }),
        );

        assert_eq!(calls.load(Ordering::SeqCst), 0);
        wait_for_calls(&calls, 1).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
