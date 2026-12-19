#![cfg(feature = "test-utils")]

use haruspex::acl::Role;
use haruspex::knock::relay::{merge_entry, ResourceMembership};
use haruspex::knock::KnockStore;
use haruspex::protocol::GossipDigestPendingKnock;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    result: String,
    knock_id: Option<String>,
    knocked_at: Option<String>,
    role: Option<Role>,
    resource_id: Option<String>,
    is_friend: Option<bool>,
    received_from: Option<String>,
    created_at: Option<i64>,
}

#[derive(Deserialize)]
struct Fixture {
    entry: GossipDigestPendingKnock,
    cases: Vec<Case>,
}

#[tokio::test]
async fn shared_relay_cases() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../fixtures/knock/k2-relay.json")).unwrap();
    for case in fixture.cases {
        let pool = haruspex::testing::open_in_memory().await;
        let store = haruspex::testing::knock_store(&pool);
        let mut entry = fixture.entry.clone();
        if let Some(id) = case.knock_id {
            entry.knock_id = id;
        }
        if let Some(timestamp) = case.knocked_at {
            entry.knocked_at = timestamp;
        }
        let sender = case.received_from.as_deref().unwrap_or("relay");
        let resource = case.resource_id.as_deref().unwrap_or("doc-1");
        let membership = ResourceMembership {
            resource_id: resource,
            role: case.role.unwrap_or(Role::Member),
        };
        let result = merge_entry(
            &store,
            &entry,
            sender,
            case.is_friend.unwrap_or(true),
            Some(membership),
        )
        .await;
        match case.result.as_str() {
            "inserted" => {
                let record = result.unwrap().unwrap().record;
                assert_eq!(
                    record.id.to_string(),
                    "550e8400-e29b-41d4-a716-446655440000",
                    "{}",
                    case.name
                );
                assert_eq!(
                    record.created_at,
                    case.created_at.unwrap() / 1000,
                    "{}",
                    case.name
                );
                let metadata = record.metadata.unwrap();
                assert_eq!(metadata["relayedBy"], Value::String(sender.to_owned()));
                assert_eq!(metadata["knockedAt"], Value::String(entry.knocked_at));
                assert_eq!(store.list_all().await.unwrap().len(), 1);
            }
            "ignored" => {
                assert!(result.unwrap().is_none(), "{}", case.name);
                assert!(store.list_all().await.unwrap().is_empty());
            }
            "error" => {
                assert!(result.is_err(), "{}", case.name);
                assert!(store.list_all().await.unwrap().is_empty());
            }
            _ => panic!("unknown result for {}", case.name),
        }
    }
}
