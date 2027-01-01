use std::{
    collections::BTreeMap,
    io,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::{
    identity::verify_signature,
    peer::{Clock, DialErrorKind, IdSource, Transport},
    social::UnixMillis,
};

use super::{runner::matches, *};

#[test]
fn cast_keys_match_typescript_and_sign_real_messages() {
    let keys: BTreeMap<CastName, String> =
        serde_json::from_str(include_str!("../../../fixtures/signing/cast-keys.json")).unwrap();
    assert_eq!(keys.len(), CastName::ALL.len());
    for name in CastName::ALL {
        let signer = cast_signer(name);
        assert_eq!(signer.key().canonical_text().unwrap(), keys[&name]);
        assert_eq!(cast_by_key(signer.key()).unwrap().name, name);
        assert!(verify_signature(
            signer.key(),
            b"cast",
            &signer.sign(b"cast")
        ));
    }
    let ids = SeqIds::new("nancy");
    assert_eq!(ids.next("request"), r#"["nancy","request","0"]"#);
    assert_eq!(
        ids.next("with \"quotes\""),
        r#"["nancy","with \"quotes\"","1"]"#
    );
}

#[test]
fn durations_are_strict_positive_safe_milliseconds() {
    for (text, expected) in [
        ("2s", 2_000),
        ("5m", 300_000),
        ("1h", 3_600_000),
        ("60d", 5_184_000_000),
        ("9007199254740s", 9_007_199_254_740_000),
    ] {
        assert_eq!(parse_duration(text), Ok(expected));
    }
    for bad in [
        "",
        "s",
        "0s",
        "01s",
        "+1s",
        "-1s",
        "1.5s",
        "1w",
        "1é",
        "1s\n",
        "9007199254741s",
    ] {
        assert_eq!(
            parse_duration(bad),
            Err(format!("invalid scenario duration: {bad}"))
        );
    }
}

#[test]
fn partial_matching_uses_javascript_array_object_and_scalar_rules() {
    for (expected, actual, ok) in [
        (
            json!([{"id":1},{"id":1}]),
            json!([{"id":2},{"id":1,"extra":true}]),
            true,
        ),
        (json!([{"id":1}]), json!([{"id":"1"}]), false),
        (json!([]), json!([1]), true),
        (json!([]), json!({}), false),
        (json!({"$length":2.0}), json!([1, 2]), true),
        (json!({"$length":"2"}), json!([1, 2]), false),
        (json!({"$length":2,"extra":true}), json!([1, 2]), false),
        (json!({"$atLeast":1}), json!(2), true),
        (json!({"$atLeast":2}), json!(1), false),
        (json!({"$atLeast":"1"}), json!(2), false),
        (json!({"$atLeast":1,"extra":true}), json!(2), false),
        (
            json!({"$length":2}),
            json!({"$length":2,"extra":true}),
            true,
        ),
        (json!({}), json!([]), false),
        (json!({"alias":null}), json!({}), false),
        (
            json!({"alias":null}),
            json!({"alias":null,"extra":false}),
            true,
        ),
        (json!(null), json!({}), false),
        (
            json!({"nested":{"at":1}}),
            json!({"nested":{"at":1.0}}),
            true,
        ),
        (json!({"nested":{"at":null}}), json!({"nested":null}), false),
    ] {
        assert_eq!(matches(&expected, &actual), ok, "{expected} vs {actual}");
    }
}

#[test]
fn clock_runs_due_timers_in_order_and_defers_newly_past_timers() {
    let at = |ms| UnixMillis::new(ms).unwrap();
    let clock = ManualClock::new(at(0));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = |label| {
        let (clock, seen) = (clock.clone(), seen.clone());
        Box::new(move || seen.lock().unwrap().push((label, clock.now().get())))
    };
    let _last = clock.schedule(at(20), record("last"));
    let _first = clock.schedule(at(10), {
        let (clock, past, now) = (clock.clone(), record("past"), record("now"));
        Box::new(move || {
            let _past = clock.schedule(at(5), past);
            let _now = clock.schedule(at(10), now);
        })
    });
    let _tie = clock.schedule(at(10), record("tie"));
    let cancelled = clock.schedule(at(15), record("cancelled"));
    cancelled.cancel();
    cancelled.cancel();
    assert_eq!(clock.pending_count(), 3);
    clock.advance_to(at(25));
    assert_eq!(
        *seen.lock().unwrap(),
        [("tie", 10), ("now", 10), ("last", 20)]
    );
    assert_eq!(clock.pending_count(), 1);
    clock.advance(-1).unwrap();
    assert_eq!(seen.lock().unwrap().last(), Some(&("past", 25)));
    assert_eq!(clock.pending_count(), 0);
}

// paused tokio time would fire a tokio timer at once; the settle bound must count real time.
#[tokio::test(start_paused = true)]
async fn settle_bound_counts_wall_time_even_when_tokio_time_is_paused() {
    use std::time::Duration;

    use super::loopback::within_wall_time;

    let (reply, replied) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        reply.send(()).unwrap();
    });
    assert!(within_wall_time(Duration::from_secs(5), replied)
        .await
        .is_some());
    let started = std::time::Instant::now();
    assert!(
        within_wall_time(Duration::from_millis(50), std::future::pending::<()>())
            .await
            .is_none()
    );
    assert!(started.elapsed() >= Duration::from_millis(50));
}

#[tokio::test]
async fn loopback_fans_out_ordered_frames_and_offline_closes_both_ends() {
    let network = LoopbackNetwork::default();
    let caller = network.transport_for(cast_key(CastName::Nancy).clone());
    let target = network.transport_for(cast_key(CastName::Sluggo).clone());
    let mut registrations = Vec::new();
    for reply in [3, 4] {
        registrations.push(target.on_stream(Arc::new(move |from, stream| {
            Box::pin(async move {
                assert_eq!(&from, cast_key(CastName::Nancy));
                assert_eq!(stream.next_frame().await?, Some(vec![1]));
                assert_eq!(stream.next_frame().await?, Some(vec![2]));
                stream.send(vec![reply]).await
            })
        })));
    }
    let stream = caller.dial(target.self_key()).await.unwrap();
    stream.send(vec![1]).await.unwrap();
    stream.send(vec![2]).await.unwrap();
    network.settle().await.unwrap();
    let mut replies = [
        stream.next_frame().await.unwrap(),
        stream.next_frame().await.unwrap(),
    ];
    replies.sort();
    assert_eq!(replies, [Some(vec![3]), Some(vec![4])]);
    network.set_online(caller.self_key(), false);
    assert_eq!(stream.next_frame().await.unwrap(), None);
    assert_eq!(
        stream.send(vec![5]).await.unwrap_err().kind(),
        io::ErrorKind::BrokenPipe
    );
    assert!(
        matches!(caller.dial(target.self_key()).await, Err(error) if error.kind == DialErrorKind::Unreachable)
    );
    network.set_online(caller.self_key(), true);
    for registration in registrations {
        registration.cancel();
    }
    assert!(caller.dial(target.self_key()).await.is_err());
    assert_eq!(network.dial_count(caller.self_key(), target.self_key()), 3);
}

struct FakePeer {
    clock: ManualClock,
    network: LoopbackNetwork,
    findings: Arc<Mutex<Vec<String>>>,
}

#[tokio::test]
async fn handler_failure_is_not_an_assertion_and_keeps_the_cursor() {
    let env = fake_world();
    let target = env
        .network
        .transport_for(cast_key(CastName::Sluggo).clone());
    let _handler = target.on_stream(Arc::new(|_, stream| {
        Box::pin(async move {
            stream.next_frame().await?;
            Err(io::Error::other("broken handler"))
        })
    }));
    let scenario = parse_scenario(
        r#"{"name":"failure","cast":["nancy","sluggo"],"steps":[
            {"peer":"nancy","do":"dial"},{"settle":true},{"peer":"nancy","expect":{"audience":"friends"}}
        ]}"#,
    ).unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &env);
    assert!(stepper.next().await.unwrap().unwrap().ok);
    assert_eq!(
        stepper.next().await.unwrap_err().to_string(),
        "scenario network failed: broken handler"
    );
    assert_eq!(stepper.index(), 1);
    assert!(stepper.next().await.unwrap().unwrap().ok);
    assert!(stepper.next().await.unwrap().unwrap().ok);
    assert!(stepper.done());
}

#[async_trait]
impl ScenarioPeer for FakePeer {
    fn name(&self) -> CastName {
        CastName::Nancy
    }

    async fn run(&self, command: &str, args: &Fields) -> Result<(), String> {
        match command {
            "dial" => {
                let transport = self.network.transport_for(cast_key(self.name()).clone());
                let stream = transport
                    .dial(cast_key(CastName::Sluggo))
                    .await
                    .map_err(|err| err.to_string())?;
                stream.send(vec![1]).await.map_err(|err| err.to_string())
            }
            "timer" => {
                let findings = self.findings.clone();
                let label = args
                    .get("label")
                    .and_then(Value::as_str)
                    .ok_or("missing timer label")?
                    .to_owned();
                let at = UnixMillis::new(self.clock.now().get() + 1_000).unwrap();
                let _timer = self
                    .clock
                    .schedule(at, Box::new(move || findings.lock().unwrap().push(label)));
                Ok(())
            }
            _ => Err(format!("unknown command: {command}")),
        }
    }

    async fn view(&self) -> Result<ScenarioView, String> {
        let mut view = ScenarioView::new("friends");
        view.findings = self.findings.lock().unwrap().clone();
        let mut friend = FriendView::new("sluggo", FriendStatus::Accepted);
        friend.alias = Some(None);
        view.friends.push(friend);
        Ok(view)
    }

    async fn restart(&self) -> Result<(), String> {
        self.findings.lock().unwrap().push("restarted".into());
        Ok(())
    }
}

fn fake_world() -> ScenarioEnv<FakePeer> {
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    ScenarioEnv::new(
        [FakePeer {
            clock: clock.clone(),
            network: network.clone(),
            findings: Default::default(),
        }],
        clock,
        network,
    )
}

#[tokio::test]
async fn stepper_reports_both_sides_and_rewinds_only_the_cursor() {
    let env = fake_world();
    let scenario = parse_scenario(r#"{"name":"stepper","cast":["nancy"],"steps":[
        {"restart":"nancy"},
        {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","alias":null}],"findings":["restarted"]}},
        {"peer":"nancy","expect":{"friends":[{"lastSeen":null}]}}
    ]}"#).unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &env);
    assert_eq!(stepper.index(), 0);
    assert!(stepper.next().await.unwrap().unwrap().ok);
    assert!(stepper.next().await.unwrap().unwrap().ok);
    let failed = stepper.next().await.unwrap().unwrap();
    assert!(!failed.ok);
    let actual = r#"{"friends":[{"peer":"sluggo","status":"accepted","alias":null}],"requests":{"incoming":[],"outgoing":[]},"audience":"friends","findings":["restarted"],"groups":{"invites":[],"memberOf":[],"owned":[]}}"#;
    let expected = r#"{"friends":[{"lastSeen":null}]}"#;
    assert_eq!(failed.expected.as_deref(), Some(expected));
    assert_eq!(failed.actual.as_deref(), Some(actual));
    assert_eq!(
        failed.message.unwrap(),
        format!("expected {expected} but got {actual}")
    );
    assert_eq!(stepper.index(), 3);
    assert!(stepper.done());
    assert!(stepper.next().await.unwrap().is_none());
    stepper.reset();
    assert!(!stepper.done());
    assert_eq!(stepper.index(), 0);
    let report = run_scenario(&scenario, &env).await.unwrap();
    assert!(!report.ok);
    assert!(report.steps[2]
        .actual
        .as_ref()
        .unwrap()
        .contains(r#"["restarted","restarted"]"#));
}

#[tokio::test]
async fn batch_runs_network_and_timers_and_continues_after_a_failed_command() {
    let env = fake_world();
    let clock = env.clock.clone();
    let start = clock.now();
    let target = env
        .network
        .transport_for(cast_key(CastName::Sluggo).clone());
    let _receiver = target.on_stream(Arc::new(move |_, stream| {
        let clock = clock.clone();
        Box::pin(async move {
            assert_eq!(stream.next_frame().await?, Some(vec![1]));
            tokio::task::yield_now().await;
            assert_eq!(clock.now(), start);
            stream.close();
            Ok(())
        })
    }));
    let scenario = parse_scenario(
        r#"{"name":"batch","cast":["nancy","sluggo"],"steps":[
        {"offline":"sluggo"},
        {"peer":"nancy","do":"dial"},
        {"online":"sluggo"},
        {"peer":"nancy","do":"dial"},
        {"peer":"nancy","do":"timer","args":{"label":"fired"}},
        {"advance":"1s"},
        {"settle":true},
        {"peer":"nancy","expect":{"findings":["fired"]}}
    ]}"#,
    )
    .unwrap();
    let report = run_scenario(&scenario, &env).await.unwrap();
    assert_eq!(report.name, "batch");
    assert!(!report.ok);
    assert_eq!(report.steps[1].message.as_deref(), Some("unreachable"));
    assert!(report.steps.iter().all(|step| step.ok == (step.index != 1)));
    assert_eq!(
        env.network
            .dial_count(cast_key(CastName::Nancy), target.self_key()),
        2
    );
    assert_eq!(env.clock.now().get(), start.get() + 1_000);
    let serialized = serde_json::to_value(report).unwrap();
    assert_eq!(
        serialized["steps"][5],
        json!({"index":5,"step":{"advance":"1s"},"ok":true})
    );
}
