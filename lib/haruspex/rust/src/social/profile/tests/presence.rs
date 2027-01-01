//! the shared presence-audience fixture: who may receive our presence and which received
//! presence is acceptable. the ts engine reads the same file.

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::social::{
    accept_presence, may_receive_presence, parse_presence_audience, PresenceAudience,
    DEFAULT_PRESENCE_AUDIENCE,
};

use super::super::super::request::tests::key;

fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Fixture {
    remote_peer: String,
    other_peer: String,
    default: String,
    parse_cases: Vec<ParseCase>,
    send_cases: Vec<SendCase>,
    accept_cases: Vec<AcceptCase>,
}

#[derive(Deserialize)]
struct EdgeInput {
    status: String,
    deleted: bool,
    // absent means the remote peer; null means an edge with no resolved key.
    #[serde(default, deserialize_with = "present")]
    peer_key: Option<Value>,
}

#[derive(Deserialize)]
struct ParseCase {
    name: String,
    input: Value,
    expected: String,
}

#[derive(Deserialize)]
struct SendCase {
    name: String,
    audience: String,
    edge: Option<EdgeInput>,
    expected: bool,
}

#[derive(Deserialize)]
struct AcceptCase {
    name: String,
    edge: Option<EdgeInput>,
    transport_peer: Option<String>,
    // the message body carries a node id, but acceptance never reads it.
    #[allow(dead_code)]
    body_node_id: String,
    expected: bool,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../../../../fixtures/presence/audience.json")).unwrap()
}

fn audience_name(audience: PresenceAudience) -> &'static str {
    match audience {
        PresenceAudience::Friends => "friends",
        PresenceAudience::Everyone => "everyone",
        PresenceAudience::Nobody => "nobody",
    }
}

fn peer(fixture: &Fixture, name: Option<&str>) -> Option<PeerKey> {
    match name? {
        "remote" => Some(key(&fixture.remote_peer)),
        "other" => Some(key(&fixture.other_peer)),
        name => panic!("unknown peer {name}"),
    }
}

fn edge(fixture: &Fixture, input: &Option<EdgeInput>) -> Option<FriendEdge> {
    let input = input.as_ref()?;
    let peer_key = match &input.peer_key {
        None => peer(fixture, Some("remote")),
        Some(value) => peer(fixture, value.as_str()),
    };
    let mut edge = FriendEdge::new(
        "edge",
        peer_key,
        None,
        FriendStatus::parse(&input.status).unwrap(),
        FriendDirection::Inbound,
        1,
    );
    edge.deleted_at = input.deleted.then_some(1);
    Some(edge)
}

#[test]
fn default_audience_is_friends() {
    assert_eq!(audience_name(DEFAULT_PRESENCE_AUDIENCE), fixture().default);
    assert_eq!(PresenceAudience::default(), DEFAULT_PRESENCE_AUDIENCE);
}

#[test]
fn parse_cases_match_shared_fixture() {
    for case in fixture().parse_cases {
        assert_eq!(
            audience_name(parse_presence_audience(&case.input)),
            case.expected,
            "{}",
            case.name
        );
    }
}

#[test]
fn send_cases_match_shared_fixture() {
    let fixture = fixture();
    for case in &fixture.send_cases {
        let audience = parse_presence_audience(&Value::String(case.audience.clone()));
        assert_eq!(
            may_receive_presence(audience, edge(&fixture, &case.edge).as_ref()),
            case.expected,
            "{}",
            case.name
        );
    }
}

#[test]
fn accept_cases_match_shared_fixture() {
    let fixture = fixture();
    for case in &fixture.accept_cases {
        let transport = peer(&fixture, case.transport_peer.as_deref());
        assert_eq!(
            accept_presence(edge(&fixture, &case.edge).as_ref(), transport.as_ref()),
            case.expected,
            "{}",
            case.name
        );
    }
}
