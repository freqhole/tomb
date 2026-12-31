use std::collections::HashSet;

use serde_json::json;

use crate::{
    knock::{KnockDirection, KnockRecord, KnockScope, KnockStatus},
    peer::{KnockAnswer, KnockAnswerOptions, PeerCore},
    protocol::RelayWireItem,
    relay::{admission::KIND, RelayTarget},
    social::{OpaqueSocialRecord, RecordId, REQUEST_PROFILE_KEY},
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, CastName, CoreScenarioPeer, ScenarioEnv,
        ScenarioStepper,
    },
};

// the setup only: the offline knock, pull and decision need crate internals the runners lack.
const WORLD: &str =
    include_str!("../../../../fixtures/relay/admission-copy-through-relay-hub.json");

async fn world() -> ScenarioEnv<CoreScenarioPeer> {
    let scenario = parse_scenario(WORLD).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "step {}: {:?}", step.index, step.message);
    }
    world
}

async fn with_core<T>(
    world: &ScenarioEnv<CoreScenarioPeer>,
    name: CastName,
    run: impl AsyncFnOnce(&PeerCore) -> T,
) -> T {
    let slot = world.peer(name).unwrap().core_slot().lock().await;
    run(slot.as_ref().unwrap()).await
}

async fn held_copies(world: &ScenarioEnv<CoreScenarioPeer>) -> usize {
    with_core(world, CastName::Rollo, async |core| {
        let store = &core.inner.options.relay.as_ref().unwrap().store;
        store
            .for_target(
                &RelayTarget::Peer(cast_key(CastName::Nancy).clone()),
                usize::MAX,
            )
            .await
            .unwrap()
            .into_iter()
            .filter(|item| item.kind == KIND)
            .count()
    })
    .await
}

async fn knocks(
    world: &ScenarioEnv<CoreScenarioPeer>,
    name: CastName,
    direction: KnockDirection,
) -> Vec<KnockRecord> {
    with_core(world, name, async |core| {
        let store = core.inner.options.knock_store.as_deref().unwrap();
        store
            .list_all()
            .await
            .unwrap()
            .into_iter()
            .filter(|row| {
                row.direction == direction
                    && row
                        .metadata
                        .as_ref()
                        .is_some_and(|metadata| metadata["app"] == "garden")
            })
            .collect()
    })
    .await
}

async fn findings(world: &ScenarioEnv<CoreScenarioPeer>, name: CastName) -> String {
    with_core(world, name, async |core| {
        format!("{:?}", core.inner.findings.lock().unwrap())
    })
    .await
}

/// the world after the host's refresh starts a sealing key delegated to its relay hub, with the
/// applicant holding the evidence the way a friend profile carries it.
async fn ready_world() -> ScenarioEnv<CoreScenarioPeer> {
    let world = world().await;
    let nancy = cast_key(CastName::Nancy).clone();
    let offer = with_core(&world, CastName::Nancy, async |core| {
        super::refresh(&core.inner, &HashSet::new()).await.unwrap();
        core.inner.admission_offer("garden").await
    })
    .await
    .expect("a live admission offer");
    with_core(&world, CastName::Sluggo, async |core| {
        let id = RecordId::new(nancy.canonical_text().unwrap()).unwrap();
        let mut tx = core.inner.options.store.begin().await.unwrap();
        let kept = tx
            .load_opaque(
                "peer_core_friend_ext",
                &id,
                crate::record::RecordLimits::DEFAULT,
            )
            .await
            .unwrap();
        let revision = kept.as_ref().map(|record| record.revision);
        let mut value = kept.map_or_else(|| json!({}), |record| record.value);
        value["haruspex.hosted-apps"] = json!({"v": 1, "apps": [
            {"id": "garden", "name": "garden", "admission": offer}
        ]});
        let row = OpaqueSocialRecord::new(
            "peer_core_friend_ext".into(),
            id.clone(),
            revision.map_or(0, |revision| revision + 1),
            1,
            None,
            1,
            value,
        )
        .unwrap();
        tx.compare_exchange_opaque(
            "peer_core_friend_ext",
            &id,
            revision,
            row,
            crate::record::RecordLimits::DEFAULT,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
    })
    .await;
    world
}

async fn knock(core: &PeerCore, message: &str) -> Result<uuid::Uuid, crate::peer::KnockError> {
    core.access()
        .knock_for_app(
            "garden",
            cast_key(CastName::Nancy),
            KnockScope::Resource {
                resource_id: "garden".into(),
                requested_role: None,
            },
            message.into(),
        )
        .await
}

/// the host's pull: a fresh minute so the hub's inbound frame budget has room, then its refresh.
async fn host_pulls(world: &ScenarioEnv<CoreScenarioPeer>) {
    world.network.settle().await.unwrap();
    world.clock.advance(120_000).unwrap();
    world.settle().await.unwrap();
    with_core(world, CastName::Nancy, async |core| {
        super::refresh(&core.inner, &HashSet::new()).await.unwrap();
    })
    .await;
    world.settle().await.unwrap();
}

#[tokio::test]
async fn the_refresh_tick_hands_off_again_after_the_relay_hub_was_away() {
    let world = ready_world().await;
    let nancy = cast_key(CastName::Nancy).clone();
    let rollo = cast_key(CastName::Rollo).clone();
    world.network.set_online(&nancy, false);
    world.network.set_online(&rollo, false);
    assert!(with_core(&world, CastName::Sluggo, async |core| knock(
        core,
        "let me in"
    )
    .await)
    .await
    .is_err());
    assert_eq!(held_copies(&world).await, 0);

    // the hub is back; the applicant's next relay refresh tick hands the copy off.
    world.network.set_online(&rollo, true);
    world.network.settle().await.unwrap();
    with_core(&world, CastName::Sluggo, async |core| {
        super::refresh(&core.inner, &HashSet::new()).await.unwrap();
    })
    .await;
    assert_eq!(
        held_copies(&world).await,
        1,
        "{}",
        findings(&world, CastName::Sluggo).await
    );
    // the mark now says handed: a later tick sends nothing more.
    with_core(&world, CastName::Sluggo, async |core| {
        super::refresh(&core.inner, &HashSet::new()).await.unwrap();
    })
    .await;
    assert_eq!(held_copies(&world).await, 1);
}

#[tokio::test]
async fn a_full_request_replaces_the_shortened_text_a_relay_hub_held() {
    let world = ready_world().await;
    let nancy = cast_key(CastName::Nancy).clone();
    let rollo = cast_key(CastName::Rollo).clone();
    let (message, bio) = ("let me in to dig", "a gardener of long standing");
    with_core(&world, CastName::Sluggo, async |core| {
        core.profile_update(crate::peer::ProfilePatch {
            bio: Some(Some(bio.into())),
            ..Default::default()
        })
        .await
        .unwrap();
    })
    .await;
    world.network.set_online(&nancy, false);
    assert!(
        with_core(&world, CastName::Sluggo, async |core| knock(core, message)
            .await)
        .await
        .is_err()
    );
    world.network.set_online(&nancy, true);
    world.network.settle().await.unwrap();

    // the held copy as a request too big to seal whole would be: the bio, then the message, cut
    // and marked shortened (D22). the test world's proofs are small, so the cut is made here.
    let item = with_core(&world, CastName::Rollo, async |core| {
        let store = &core.inner.options.relay.as_ref().unwrap().store;
        store
            .for_target(&RelayTarget::Peer(nancy.clone()), usize::MAX)
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.kind == KIND)
            .unwrap()
    })
    .await;
    with_core(&world, CastName::Nancy, async |core| {
        let wire = RelayWireItem {
            id: item.id.clone(),
            kind: item.kind.clone(),
            payload: crate::identity::signing::base64url_encode(&item.payload),
            suite: Some(item.suite.clone()),
            slot: None,
            remaining_ttl_ms: None,
        };
        let mut opened = core
            .inner
            .open_held(&rollo, &wire)
            .await
            .unwrap()
            .expect("the copy opens");
        opened.shortened = true;
        opened.text.message = message[..6].into();
        if let Some(card) = opened.text.card.as_mut() {
            card.bio = Some(bio[..6].into());
        }
        assert!(core.inner.knock_held(&opened).await.unwrap());
    })
    .await;
    let inbound = knocks(&world, CastName::Nancy, KnockDirection::Inbound).await;
    assert_eq!(
        inbound.len(),
        1,
        "{}",
        findings(&world, CastName::Nancy).await
    );
    assert_eq!(inbound[0].message, &message[..6]);

    // the applicant's next direct contact carries the full request, which replaces the text.
    with_core(&world, CastName::Sluggo, async |core| {
        core.inner.refresh_knocks(&nancy).await.unwrap();
    })
    .await;
    world.settle().await.unwrap();
    let inbound = knocks(&world, CastName::Nancy, KnockDirection::Inbound).await;
    assert_eq!(inbound.len(), 1);
    assert_eq!(inbound[0].status, KnockStatus::Pending);
    assert_eq!(inbound[0].message, message);
    assert_eq!(
        inbound[0].metadata.as_ref().unwrap()[REQUEST_PROFILE_KEY]["bio"],
        json!(bio)
    );
    // the full copy the hub still holds adds nothing when the host pulls it.
    host_pulls(&world).await;
    let inbound = knocks(&world, CastName::Nancy, KnockDirection::Inbound).await;
    assert_eq!(inbound[0].message, message);
}

#[tokio::test]
async fn offline_host_decides_a_request_its_relay_hub_held() {
    let world = ready_world().await;
    let nancy = cast_key(CastName::Nancy).clone();

    world.network.set_online(&nancy, false);
    let result = with_core(&world, CastName::Sluggo, async |core| {
        knock(core, "let me in").await
    })
    .await;
    assert!(result.is_err());
    assert_eq!(
        held_copies(&world).await,
        1,
        "{result:?} {}",
        findings(&world, CastName::Sluggo).await
    );
    // the applicant's stored copy goes again, and the hub keeps one.
    let row = knocks(&world, CastName::Sluggo, KnockDirection::Outbound).await;
    assert_eq!(row.len(), 1);
    with_core(&world, CastName::Sluggo, async |core| {
        let row = &row[0];
        assert!(core
            .inner
            .hand_to_relay_hub(
                &nancy,
                "garden",
                &row.id.to_string(),
                row.metadata.as_ref(),
                &row.message
            )
            .await
            .unwrap());
    })
    .await;
    assert_eq!(held_copies(&world).await, 1);

    // the host comes back, pulls the copy and holds one pending request.
    world.network.set_online(&nancy, true);
    host_pulls(&world).await;
    assert_eq!(
        held_copies(&world).await,
        0,
        "{} {}",
        findings(&world, CastName::Nancy).await,
        findings(&world, CastName::Rollo).await
    );
    let inbound = knocks(&world, CastName::Nancy, KnockDirection::Inbound).await;
    assert_eq!(inbound.len(), 1, "{inbound:?}");
    assert_eq!(inbound[0].status, KnockStatus::Pending);
    assert_eq!(
        inbound[0].node_id,
        cast_key(CastName::Sluggo).canonical_text().unwrap()
    );
    // a second pull finds nothing new.
    with_core(&world, CastName::Nancy, async |core| {
        super::refresh(&core.inner, &HashSet::new()).await.unwrap();
    })
    .await;
    assert_eq!(
        knocks(&world, CastName::Nancy, KnockDirection::Inbound)
            .await
            .len(),
        1
    );

    // the host decides once, and the applicant learns that one outcome.
    with_core(&world, CastName::Nancy, async |core| {
        core.access()
            .respond_to_knock(
                inbound[0].id,
                KnockAnswer::Accept,
                KnockAnswerOptions::default(),
            )
            .await
            .unwrap();
    })
    .await;
    world.settle().await.unwrap();
    with_core(&world, CastName::Sluggo, async |core| {
        core.inner.refresh_knocks(&nancy).await.unwrap();
    })
    .await;
    world.settle().await.unwrap();
    let outbound = knocks(&world, CastName::Sluggo, KnockDirection::Outbound).await;
    assert_eq!(outbound.len(), 1);
    assert_eq!(outbound[0].status, KnockStatus::Accepted, "{outbound:?}");
    let inbound = knocks(&world, CastName::Nancy, KnockDirection::Inbound).await;
    assert_eq!(inbound.len(), 1);
    assert_eq!(inbound[0].status, KnockStatus::Accepted);
}
