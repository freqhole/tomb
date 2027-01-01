use crate::{
    peer::Transport,
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, run_scenario, CastName, LoopbackNetwork,
        ScenarioStepper,
    },
};

#[tokio::test]
async fn app_status_consent_fixture_passes() {
    let scenario = parse_scenario(include_str!(
        "../../../../fixtures/scenarios/access/app-status.json"
    ))
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let report = run_scenario(&scenario, &world).await.unwrap();
    assert!(report.ok, "{:#?}", report.steps);
}

#[tokio::test]
async fn last_seen_survives_restart_and_expires_at_ninety_seconds() {
    let scenario = parse_scenario(
        r#"{"name":"presence-clock","cast":["nancy","sluggo"],"steps":[
          {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
          {"settle":true},
          {"peer":"sluggo","do":"acceptRequest","args":{"from":"nancy"}},
          {"settle":true},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"online","lastSeen":1700000000000}]}},
          {"offline":"sluggo"},
          {"advance":"89s"},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"online"}]}},
          {"advance":"1s"},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"offline","lastSeen":1700000000000}]}},
          {"restart":"nancy"},
          {"settle":true},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"offline","lastSeen":1700000000000}]}}
        ]}"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let report = run_scenario(&scenario, &world).await.unwrap();
    assert!(report.ok, "{:#?}", report.steps);
}

#[tokio::test]
async fn heartbeat_uses_the_authenticated_sender_not_the_claimed_node() {
    let scenario = parse_scenario(
        r#"{"name":"presence-sender","cast":["nancy","sluggo","butch"],"steps":[
          {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
          {"settle":true},
          {"peer":"sluggo","do":"acceptRequest","args":{"from":"nancy"}},
          {"settle":true},
          {"offline":"sluggo"},
          {"advance":"100s"},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"offline"}]}},
          {"settle":true},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"offline"}]}},
          {"settle":true},
          {"peer":"nancy","expect":{"friends":[{"peer":"sluggo","presence":"online"}]}}
        ]}"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    for _ in 0..7 {
        let step = stepper.next().await.unwrap().unwrap();
        assert!(step.ok, "{step:?}");
    }

    send_heartbeat(&world.network, CastName::Butch, CastName::Sluggo).await;
    for _ in 0..2 {
        let step = stepper.next().await.unwrap().unwrap();
        assert!(step.ok, "{step:?}");
    }

    world.network.set_online(cast_key(CastName::Sluggo), true);
    send_heartbeat(&world.network, CastName::Sluggo, CastName::Butch).await;
    for _ in 0..2 {
        let step = stepper.next().await.unwrap().unwrap();
        assert!(step.ok, "{step:?}");
    }
}

async fn send_heartbeat(network: &LoopbackNetwork, sender: CastName, claimed: CastName) {
    let transport = network.transport_for(cast_key(sender).clone());
    let stream = transport.dial(cast_key(CastName::Nancy)).await.unwrap();
    let body = serde_json::json!({
        "type": "heartbeat", "v": 1,
        "nodeId": cast_key(claimed).canonical_text().unwrap(), "username": "ignored"
    });
    stream
        .send(serde_json::to_vec(&body).unwrap())
        .await
        .unwrap();
    stream.close();
}
