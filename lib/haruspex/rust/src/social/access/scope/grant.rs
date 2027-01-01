//! portable app grants and fail-closed loading from stored records.

use std::collections::BTreeSet;

use super::*;
use crate::record::{Enveloped, ExtRegistry, RecordBody, RecordLimits};

const BODY_FIELDS: &[&str] = &["app", "scopes", "granted_at", "expires_at"];
const RESERVED_FIELDS: &[&str] = &["id", "rev", "updated_at", "deleted_at", "v", "ext", "extra"];

impl RecordBody for AppGrantBody {
    const KIND: &'static str = "social.app_grant";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        if !self.valid_fields()
            || !self.unknown_fields.is_valid_with_limits(limits)
            || self.unknown_fields.iter().any(|(key, _)| {
                RESERVED_FIELDS.contains(&key.as_str()) || BODY_FIELDS.contains(&key.as_str())
            })
        {
            return Err("invalid app grant body".into());
        }
        Ok(())
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let mut fields = value
            .as_object()
            .cloned()
            .ok_or_else(|| "app grant body must be an object".to_owned())?;
        if fields
            .keys()
            .any(|key| RESERVED_FIELDS.contains(&key.as_str()))
        {
            return Err("app grant body contains a reserved field".into());
        }
        let unknown_keys: Vec<_> = fields
            .keys()
            .filter(|key| !BODY_FIELDS.contains(&key.as_str()))
            .cloned()
            .collect();
        let mut unknown = serde_json::Map::new();
        for key in unknown_keys {
            if let Some(value) = fields.remove(&key) {
                unknown.insert(key, value);
            }
        }
        let mut grant: Self =
            serde_json::from_value(Value::Object(fields)).map_err(|error| error.to_string())?;
        grant.unknown_fields = Extra::from_value_with_limits(Value::Object(unknown), limits);
        Ok(grant)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn index(&self) -> Vec<(String, String)> {
        vec![("app".to_owned(), self.app.clone())]
    }
}

/// loads the latest live records supplied by a trusted persistence layer.
///
/// duplicate ids, future versions, and unknown authorization fields fail closed.
pub fn grants_from_records(
    records: &[Enveloped<AppGrantBody>],
) -> Result<Vec<AppGrantBody>, String> {
    grants_from_records_with_policy(records, RecordLimits::default(), &ExtRegistry::standard())
}

pub fn grants_from_records_with_policy(
    records: &[Enveloped<AppGrantBody>],
    limits: RecordLimits,
    registry: &ExtRegistry,
) -> Result<Vec<AppGrantBody>, String> {
    let mut ids = BTreeSet::new();
    let mut grants = Vec::new();
    for record in records {
        record.validate_with_policy(limits, registry)?;
        if record.envelope.v != AppGrantBody::V {
            return Err("unsupported app grant version".into());
        }
        if !ids.insert(record.envelope.id.as_str()) {
            return Err("duplicate app grant record id".into());
        }
        if record.envelope.deleted_at.is_some() {
            continue;
        }
        if !record.body.authorizable() {
            return Err("app grant contains unknown authorization fields".into());
        }
        grants.push(record.body.clone());
    }
    Ok(grants)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::{authorize, AuthorizationPolicy, Caller, Scope, UnlistedAppPolicy, Verb};

    #[derive(Deserialize)]
    struct Fixture {
        base: Value,
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        records: Vec<serde_json::Map<String, Value>>,
        verb: Verb,
        now: i64,
        expected: String,
        #[serde(default)]
        roundtrip: bool,
    }

    #[test]
    fn shared_stored_grants_authorize_and_preserve_wire_data() {
        let fixture: Fixture = serde_json::from_str(include_str!(
            "../../../../fixtures/social/policy/grant-records.json"
        ))
        .unwrap();
        for case in fixture.cases {
            let result = (|| -> Result<String, String> {
                let mut records = Vec::new();
                for patch in case.records {
                    let mut wire = fixture.base.clone();
                    wire.as_object_mut().unwrap().extend(patch);
                    let record: Enveloped<AppGrantBody> =
                        serde_json::from_value(wire.clone()).map_err(|error| error.to_string())?;
                    if case.roundtrip {
                        assert_eq!(
                            serde_json::to_value(&record).unwrap(),
                            wire,
                            "{}",
                            case.name
                        );
                    }
                    records.push(record);
                }
                let grants = grants_from_records(&records)?;
                let policy = AuthorizationPolicy {
                    unlisted: UnlistedAppPolicy::Deny,
                    ..Default::default()
                };
                let decision = authorize(
                    &policy,
                    &grants,
                    &ExtRegistry::standard(),
                    &Caller::new("calendar"),
                    &Scope::Dataset {
                        name: "contacts".into(),
                    },
                    case.verb,
                    case.now,
                );
                Ok(serde_json::to_value(decision)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned())
            })()
            .unwrap_or_else(|_| "error".to_owned());
            assert_eq!(result, case.expected, "{}", case.name);
        }
    }

    #[test]
    fn app_owned_extension_uses_supplied_registry() {
        static SPEC: crate::record::ExtSpec = crate::record::ExtSpec {
            namespace: "calendar",
            owner: "calendar",
            version: 1,
            carriage_kinds: &["social.app_grant"],
            max_bytes: 128,
            validate_v1: |value| value["ok"] == true,
        };
        let fixture: Fixture = serde_json::from_str(include_str!(
            "../../../../fixtures/social/policy/grant-records.json"
        ))
        .unwrap();
        let mut registry = ExtRegistry::standard();
        registry.register(&SPEC).unwrap();
        let limits = RecordLimits::default();
        let mut wire = fixture.base;
        wire["ext"] = serde_json::json!({"calendar": {"v": 1, "ok": true}});
        let record =
            Enveloped::<AppGrantBody>::from_value_with_policy(wire, limits, &registry).unwrap();
        assert_eq!(
            grants_from_records_with_policy(&[record], limits, &registry)
                .unwrap()
                .len(),
            1
        );
        let mut bad = serde_json::to_value(AppGrantBody::new("calendar", vec![], 0, None)).unwrap();
        bad["id"] = serde_json::json!("bad");
        bad["rev"] = serde_json::json!(0);
        bad["updated_at"] = serde_json::json!(0);
        bad["v"] = serde_json::json!(1);
        bad["ext"] = serde_json::json!({"calendar": {"v": 1, "ok": false}});
        assert!(Enveloped::<AppGrantBody>::from_value_with_policy(bad, limits, &registry).is_err());
    }

    #[tokio::test]
    async fn shared_grant_lifecycle_refreshes_from_persisted_stores() {
        use crate::identity::PeerKey;
        use crate::social::{
            effective_policy, DeltaOperation, MemorySocialStore, PolicyBounds, RecordId,
            SocialDelta, SocialPolicy, SocialRecord, SocialRecordKind, SocialScope, SocialStore,
            SqliteSocialStore, UnixMillis,
        };

        #[derive(Deserialize)]
        struct Lifecycle {
            base: Value,
            steps: Vec<Step>,
        }
        #[derive(Deserialize)]
        #[serde(tag = "op", rename_all = "snake_case")]
        enum Step {
            Check {
                name: String,
                verb: Verb,
                now: i64,
                expected: String,
            },
            Grant {
                rev: u64,
                verb: Verb,
                expires_at: Option<i64>,
            },
            Revoke {
                rev: u64,
                deleted_at: i64,
            },
            Policy {
                rev: u64,
                unlisted: UnlistedAppPolicy,
            },
        }

        let fixture: Lifecycle = serde_json::from_str(include_str!(
            "../../../../fixtures/social/policy/grant-lifecycle.json"
        ))
        .unwrap();
        let owner = PeerKey::parse(&format!("ed25519-v1:{}", "a".repeat(64))).unwrap();
        let stores: Vec<Box<dyn SocialStore>> = vec![
            Box::new(MemorySocialStore::new(owner.clone()).unwrap()),
            Box::new(
                SqliteSocialStore::new(crate::sqlite::test_pool().await, owner.clone()).unwrap(),
            ),
        ];
        let registry = ExtRegistry::standard();
        for store in stores {
            for step in &fixture.steps {
                let mut tx = store.begin().await.unwrap();
                let operation = match step {
                    Step::Check {
                        name,
                        verb,
                        now,
                        expected,
                    } => {
                        for peers in [vec![], vec![owner.clone()]] {
                            let snapshot = tx
                                .load(&SocialScope {
                                    local_peer: owner.clone(),
                                    peers,
                                    record_kinds: vec![SocialRecordKind::AppGrant],
                                    group_ids: vec![],
                                })
                                .await
                                .unwrap();
                            let effective =
                                effective_policy(&snapshot.policy, &PolicyBounds::default())
                                    .unwrap();
                            let grants = grants_from_records(&snapshot.app_grants).unwrap();
                            let decision = authorize(
                                &effective.apps,
                                &grants,
                                &registry,
                                &Caller::new("calendar"),
                                &Scope::Dataset {
                                    name: "friends".into(),
                                },
                                *verb,
                                *now,
                            );
                            assert_eq!(
                                serde_json::to_value(decision).unwrap(),
                                *expected,
                                "{name}"
                            );
                        }
                        tx.rollback().await;
                        continue;
                    }
                    Step::Grant {
                        rev,
                        verb,
                        expires_at,
                    } => {
                        let mut value = fixture.base.clone();
                        value["rev"] = serde_json::json!(rev);
                        value["expires_at"] = serde_json::json!(expires_at);
                        value["scopes"] = serde_json::json!([{
                            "scope": {"kind": "dataset", "name": "friends"}, "verb": verb
                        }]);
                        DeltaOperation::Upsert {
                            record: SocialRecord::AppGrant(serde_json::from_value(value).unwrap()),
                        }
                    }
                    Step::Revoke { rev, deleted_at } => DeltaOperation::Tombstone {
                        record_kind: SocialRecordKind::AppGrant,
                        id: RecordId::new("grant-1").unwrap(),
                        expected_rev: *rev,
                        deleted_at: UnixMillis::new(*deleted_at).unwrap(),
                    },
                    Step::Policy { rev, unlisted } => {
                        let mut policy = SocialPolicy::default();
                        policy.envelope.rev = *rev;
                        policy.apps.unlisted = *unlisted;
                        DeltaOperation::Upsert {
                            record: SocialRecord::SocialPolicy(policy),
                        }
                    }
                };
                tx.apply(SocialDelta {
                    operations: vec![operation],
                    ..SocialDelta::default()
                })
                .await
                .unwrap();
                tx.commit().await.unwrap();
            }
        }
    }
}
