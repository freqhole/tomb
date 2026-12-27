use std::collections::HashMap;

use haruspex::devices::{create_add_key, create_genesis, create_remove_key, NewDevice};
use haruspex::identity::Ed25519Signer;
use haruspex::protocol::codec::{resolve_sender, SenderResolution};
use haruspex::social::{
    statement_bytes, IncomingFriendRequest, RelayEvent, RelayOriginBinding, SignedOriginVerifier,
    UnixMillis,
};
use serde::Deserialize;
use serde_json::json;

#[test]
fn resolves_shared_sender_cases() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/devices/resolve-sender.json")).unwrap();
    let key = |name: &str| {
        let seed = u8::try_from(fixture["keys"][name].as_u64().unwrap()).unwrap();
        Ed25519Signer::from_seed(&[seed; 32]).key().clone()
    };
    let set = |name: &str| {
        let devices: Vec<_> = fixture["sets"][name]
            .as_object()
            .unwrap()
            .iter()
            .map(|(device, status)| json!({ "key": key(device), "status": status, "addedAt": 0 }))
            .collect();
        serde_json::from_value(json!({
            "identity": key(name.strip_prefix("suspended-").unwrap_or(name)),
            "devices": devices, "heads": [], "rejected": [], "degraded": [], "rules": 1, "retired": false,
        }))
        .unwrap()
    };
    let own = key("own");
    for case in fixture["cases"].as_array().unwrap() {
        let own_set = set(case["own"].as_str().unwrap_or("own"));
        let device = case["device"].as_str().unwrap();
        let friends = case["friends"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|name| set(name.as_str().unwrap()))
            .collect::<Vec<_>>();
        let friend = key("friend");
        let expected = match case["expected"].as_str().unwrap() {
            "own_sibling" => SenderResolution::OwnSibling,
            "friend:friend" => SenderResolution::Friend(&key("friend")),
            "removed:friend" => SenderResolution::Removed(&key("friend")),
            "suspended:own" => SenderResolution::Suspended(&own),
            "suspended:friend" => SenderResolution::Suspended(&friend),
            "unknown" => SenderResolution::Unknown,
            kind => panic!("unexpected resolution {kind}"),
        };
        assert_eq!(
            resolve_sender(&key(device), &own, Some(&own_set), &friends),
            expected
        );
    }
}

#[derive(Deserialize)]
struct Fixture {
    seeds: HashMap<String, u8>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    signer: String,
    by: Option<String>,
    device: Option<String>,
    #[serde(default)]
    stored: Vec<String>,
    #[serde(default)]
    authority: Vec<String>,
    repeat_genesis: Option<usize>,
    suite: Option<String>,
    valid: bool,
    #[serde(default)]
    proved: usize,
}

#[test]
fn verifies_shared_authority_cases() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../fixtures/devices/authority.json")).unwrap();
    let signer = |name: &str| Ed25519Signer::from_seed(&[fixture.seeds[name]; 32]);
    let genesis = signer("genesis");
    let phone = signer("phone");
    let now = UnixMillis::new(1).unwrap();
    let first = create_genesis(&genesis).unwrap();
    let added = create_add_key(
        genesis.key(),
        &genesis,
        NewDevice::Signer(&phone),
        vec![first.id.clone()],
        now,
        None,
    )
    .unwrap();
    let mut bad = added.clone();
    bad.signature.value = "AA".into();
    let ops = HashMap::from([
        ("genesis", first.clone()),
        ("phone", added.clone()),
        ("bad-phone", bad),
        (
            "other-genesis",
            create_genesis(&signer("outsider")).unwrap(),
        ),
        (
            "remove-phone",
            create_remove_key(
                genesis.key(),
                &genesis,
                phone.key(),
                vec![added.id.clone()],
                now,
            )
            .unwrap(),
        ),
        (
            "remove-genesis",
            create_remove_key(genesis.key(), &phone, genesis.key(), vec![added.id], now).unwrap(),
        ),
    ]);

    for case in fixture.cases {
        let event: IncomingFriendRequest = serde_json::from_value(json!({
            "request_id": "authority",
            "from": genesis.key(),
            "introduction": { "name": "nancy", "bio": null, "avatar": null, "accent": null, "message": null, "via": null, "vouched_by": null },
            "sent_at": null, "expires_at": null, "relayed_by": null, "source": "direct",
        })).unwrap();
        let device = case.device.as_deref().map(signer);
        let binding = RelayOriginBinding::new(
            device.as_ref().map_or_else(
                || signer("relay").key().clone(),
                |signer| signer.key().clone(),
            ),
            signer("target").key().clone(),
            RelayEvent::Request(event),
        );
        let mut proof = signer(&case.signer).sign(&statement_bytes(&binding).unwrap());
        if let Some(suite) = case.suite {
            proof.suite = suite;
        }
        let mut signature = serde_json::to_value(proof).unwrap();
        if let Some(by) = case.by {
            signature["by"] = json!(signer(&by).key());
        }
        let load = |ids: Vec<String>| {
            ids.iter()
                .map(|id| ops[id.as_str()].clone())
                .collect::<Vec<_>>()
        };
        let stored = load(case.stored);
        let carried = case
            .repeat_genesis
            .map_or_else(|| load(case.authority), |count| vec![first.clone(); count]);
        let evidence =
            serde_json::to_vec(&json!({ "signature": signature, "authority": carried })).unwrap();
        let verified = SignedOriginVerifier.verify_evidence(
            &evidence,
            &binding,
            device.as_ref().map(Ed25519Signer::key),
            &stored,
        );
        assert_eq!(
            verified.as_ref().map(Vec::len),
            case.valid.then_some(case.proved),
            "{}",
            case.name
        );
    }
}
