//! body-only policy record for the shared record envelope.

use super::*;
use crate::record::{Enveloped, RecordBody, RecordLimits};

const RESERVED_FIELDS: &[&str] = &["id", "rev", "updated_at", "deleted_at", "v", "ext", "extra"];

pub(super) fn default_request_mode() -> RequestMode {
    RequestMode::Everyone
}

impl Default for SocialPolicyBody {
    fn default() -> Self {
        Self {
            request_mode: RequestMode::Everyone,
            accept: AcceptSettings::default(),
            profile: default_profile_policy(),
            profile_rules: ProfileRules::default(),
            relay: RelayPolicy::default(),
            limits: AbuseLimits::default(),
            blocked: BlockedHandling::default(),
            tombstones: TombstonePolicy::default(),
            knock: KnockSettings::default(),
            apps: AuthorizationPolicy::default(),
            app_bounds: PolicyBounds::default(),
            unknown_fields: Extra::default(),
        }
    }
}

impl RecordBody for SocialPolicyBody {
    const KIND: &'static str = "social.policy";
    const V: u32 = SOCIAL_POLICY_V;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        if !self.unknown_fields.is_valid_with_limits(limits)
            || self
                .unknown_fields
                .iter()
                .any(|(key, _)| RESERVED_FIELDS.contains(&key.as_str()))
        {
            return Err("invalid unknown policy fields".into());
        }
        let mut body = self.clone();
        body.unknown_fields = Extra::default();
        let value = serde_json::to_value(&body).map_err(|error| error.to_string())?;
        let policy: SocialPolicy =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        policy.validate().map_err(|error| error.to_string())
    }

    fn from_value_with_limits(value: Value, limits: RecordLimits) -> Result<Self, String> {
        let mut fields = value
            .as_object()
            .cloned()
            .ok_or_else(|| "policy body must be an object".to_owned())?;
        if fields
            .keys()
            .any(|key| RESERVED_FIELDS.contains(&key.as_str()))
        {
            return Err("policy body contains a reserved field".into());
        }

        let defaults = serde_json::to_value(Self::default()).map_err(|error| error.to_string())?;
        let known = defaults
            .as_object()
            .ok_or_else(|| "invalid default policy body".to_owned())?;
        let unknown = fields
            .keys()
            .filter(|key| !known.contains_key(*key))
            .cloned()
            .collect::<Vec<_>>();
        let mut extra = serde_json::Map::new();
        for key in unknown {
            if let Some(value) = fields.remove(&key) {
                extra.insert(key, value);
            }
        }
        let mut body: Self =
            serde_json::from_value(Value::Object(fields)).map_err(|error| error.to_string())?;
        body.unknown_fields = Extra::from_value_with_limits(Value::Object(extra), limits);
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }
}

impl TryFrom<SocialPolicy> for Enveloped<SocialPolicyBody> {
    type Error = String;

    fn try_from(policy: SocialPolicy) -> Result<Self, Self::Error> {
        let value = serde_json::to_value(policy).map_err(|error| error.to_string())?;
        serde_json::from_value(value).map_err(|error| error.to_string())
    }
}

impl TryFrom<Enveloped<SocialPolicyBody>> for SocialPolicy {
    type Error = String;

    fn try_from(record: Enveloped<SocialPolicyBody>) -> Result<Self, Self::Error> {
        let value = serde_json::to_value(record).map_err(|error| error.to_string())?;
        let policy: Self = serde_json::from_value(value).map_err(|error| error.to_string())?;
        policy.validate().map_err(|error| error.to_string())?;
        Ok(policy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_body_matches_shared_wire_fixture() {
        let expected: Value =
            serde_json::from_str(include_str!("../../../fixtures/social/policy/body.json"))
                .unwrap();
        let body = SocialPolicyBody::default();
        assert_eq!(serde_json::to_value(&body).unwrap(), expected);
        assert_eq!(
            serde_json::from_value::<SocialPolicyBody>(expected).unwrap(),
            body
        );
        assert!(body.validate().is_ok());
    }

    #[test]
    fn partial_body_bounds_match_shared_wire_defaults() {
        let expected: Value = serde_json::from_str(include_str!(
            "../../../fixtures/social/policy/body-bounds-defaults.json"
        ))
        .unwrap();
        let body: SocialPolicyBody = serde_json::from_value(serde_json::json!({
            "app_bounds": {}
        }))
        .unwrap();
        assert!(body.validate().is_ok());
        assert_eq!(serde_json::to_value(body).unwrap()["app_bounds"], expected);
        let body: SocialPolicyBody = serde_json::from_value(serde_json::json!({
            "relay": {"namespaces": {}}
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(body).unwrap()["relay"]["namespaces"],
            serde_json::json!({"default": "pass_through", "overrides": {}})
        );
        assert!(
            serde_json::from_value::<SocialPolicyBody>(serde_json::json!({
                "app_bounds": {"relay_scope": {"friends": true}}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<SocialPolicyBody>(serde_json::json!({
                "profile": {}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<SocialPolicyBody>(serde_json::json!({
                "blocked": {}
            }))
            .is_err()
        );
    }

    #[test]
    fn stored_app_settings_drive_authorization() {
        let body: SocialPolicyBody = serde_json::from_value(serde_json::json!({
            "apps": {"unlisted": "deny"}
        }))
        .unwrap();
        assert!(body.validate().is_ok());
        let scope = crate::social::Scope::Dataset {
            name: "profile".into(),
        };
        assert_eq!(
            crate::social::authorize(
                &body.apps,
                &[],
                &crate::record::ExtRegistry::standard(),
                &crate::social::Caller::new("other"),
                &scope,
                crate::social::Verb::Read,
                0,
            ),
            crate::social::AuthorizationDecision::Deny
        );
        let legacy: SocialPolicyBody = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(
            legacy.apps.unlisted,
            crate::social::UnlistedAppPolicy::Prompt
        );
        assert!(serde_json::from_value::<SocialPolicyBody>(
            serde_json::json!({"apps": {"unlisted": null}})
        )
        .is_err());
    }

    #[test]
    fn shared_serialized_effective_authorization_cases() {
        use crate::social::{authorize, AppGrantBody, Caller, Scope, Verb};

        #[derive(Deserialize)]
        struct Case {
            name: String,
            policy: Value,
            app: String,
            scope: Scope,
            verb: Verb,
            grants: Vec<AppGrantBody>,
            expected: String,
        }

        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../fixtures/social/policy/effective-authorization.json"
        ))
        .unwrap();
        for case in cases {
            let actual = (|| -> Result<String, String> {
                let policy: SocialPolicy =
                    serde_json::from_value(case.policy).map_err(|error| error.to_string())?;
                let record = Enveloped::<SocialPolicyBody>::try_from(policy)?;
                let wire = serde_json::to_string(&record).map_err(|error| error.to_string())?;
                let record: Enveloped<SocialPolicyBody> =
                    serde_json::from_str(&wire).map_err(|error| error.to_string())?;
                let policy = SocialPolicy::try_from(record)?;
                let effective = effective_policy(&policy, &PolicyBounds::default())
                    .map_err(|error| error.to_string())?;
                let decision = authorize(
                    &effective.apps,
                    &case.grants,
                    &crate::record::ExtRegistry::standard(),
                    &Caller::new(case.app),
                    &case.scope,
                    case.verb,
                    0,
                );
                serde_json::to_value(decision)
                    .map_err(|error| error.to_string())?
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid decision".to_owned())
            })()
            .unwrap_or_else(|_| "invalid".to_owned());
            assert_eq!(actual, case.expected, "{}", case.name);
        }
    }

    #[test]
    fn shared_profile_limits_survive_policy_projection() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            policy: Value,
            #[serde(default)]
            app_limits: Option<Value>,
            #[serde(default)]
            stored_app_limits: Option<Value>,
            field: String,
            value: String,
            expected: String,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../fixtures/profile/policy-rules.json"))
                .unwrap();
        for case in cases {
            let actual = (|| -> Result<&str, String> {
                let mut policy: SocialPolicy =
                    serde_json::from_value(case.policy).map_err(|error| error.to_string())?;
                if let Some(value) = case.stored_app_limits {
                    policy.app_bounds.profile_rules =
                        serde_json::from_value(value).map_err(|error| error.to_string())?;
                }
                let policy: SocialPolicy =
                    serde_json::from_value(serde_json::to_value(policy).unwrap())
                        .map_err(|error| error.to_string())?;
                let bounds = PolicyBounds {
                    profile_rules: match case.app_limits {
                        Some(value) => serde_json::from_value::<ProfileRules>(value)
                            .map_err(|error| error.to_string())?,
                        None => ProfileRules::default(),
                    },
                    ..Default::default()
                };
                let effective =
                    effective_policy(&policy, &bounds).map_err(|error| error.to_string())?;
                assert_eq!(
                    effective.trace.iter().any(|entry| {
                        entry.field == "profile_rules"
                            && entry.app_bound == "app_bounds.profile_rules"
                    }),
                    effective.profile_rules != policy.profile_rules,
                    "{}",
                    case.name
                );
                let rules = effective.profile_rules;
                let valid = match case.field.as_str() {
                    "display_name" => rules.validate_display_name(&case.value).is_ok(),
                    "bio" => rules.validate_bio(&case.value).is_ok(),
                    "avatar" => rules.validate_avatar(&case.value).is_ok(),
                    _ => return Err("unknown profile field".into()),
                };
                Ok(if valid { "accepted" } else { "rejected" })
            })()
            .unwrap_or("invalid_policy");
            assert_eq!(actual, case.expected, "{}", case.name);
        }
    }

    #[test]
    fn shared_body_validation_cases() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            path: [String; 2],
            value: Value,
            accepted: bool,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../fixtures/social/policy/body-cases.json"
        ))
        .unwrap();
        let default: Value =
            serde_json::from_str(include_str!("../../../fixtures/social/policy/body.json"))
                .unwrap();
        for case in cases {
            let mut wire = default.clone();
            wire[&case.path[0]][&case.path[1]] = case.value;
            let body = serde_json::from_value::<SocialPolicyBody>(wire.clone());
            let accepted = body.as_ref().is_ok_and(|body| body.validate().is_ok());
            assert_eq!(accepted, case.accepted, "{}", case.name);
            if accepted {
                assert_eq!(
                    serde_json::to_value(body.unwrap()).unwrap(),
                    wire,
                    "{}",
                    case.name
                );
            }
        }
    }

    #[test]
    fn policy_body_round_trips_in_shared_envelope() {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["v"] = serde_json::json!(2);
        wire["future_policy"] = serde_json::json!({"retained": true});
        let record: Enveloped<SocialPolicyBody> = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(record.kind(), "social.policy");
        assert_eq!(record.body_version(), SOCIAL_POLICY_V);
        assert_eq!(
            record.unknown_fields().get("future_policy"),
            Some(&serde_json::json!({"retained": true}))
        );
        assert_eq!(serde_json::to_value(record).unwrap(), wire);
    }

    #[test]
    fn policy_body_rejects_invalid_values_and_enforces_record_limits() {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["relay"]["ttl_days"] = serde_json::json!(0);
        assert!(serde_json::from_value::<Enveloped<SocialPolicyBody>>(wire).is_err());

        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["future_policy"] = serde_json::json!("x".repeat(32));
        assert!(Enveloped::<SocialPolicyBody>::from_value_with_limits(
            wire,
            RecordLimits::new(16, 8),
        )
        .is_err());
        assert!(SocialPolicyBody::from_value_with_limits(
            serde_json::json!({"id": "not a body field"}),
            RecordLimits::default(),
        )
        .is_err());
    }

    #[test]
    fn custom_record_limits_can_preserve_larger_unknown_fields() {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["future_policy"] = serde_json::json!("x".repeat(MAX_EXTRA_BYTES + 1));
        let record = Enveloped::<SocialPolicyBody>::from_value_with_limits(
            wire.clone(),
            RecordLimits::new(MAX_EXTRA_BYTES + 100, MAX_EXTRA_DEPTH),
        )
        .unwrap();
        assert_eq!(serde_json::to_value(record).unwrap(), wire);
    }

    #[test]
    fn legacy_engine_policy_converts_without_losing_wire_fields() {
        let mut wire = serde_json::to_value(SocialPolicy::default()).unwrap();
        wire["future_policy"] = serde_json::json!({"retained": true});
        let policy: SocialPolicy = serde_json::from_value(wire.clone()).unwrap();
        let record = Enveloped::<SocialPolicyBody>::try_from(policy).unwrap();
        let restored = SocialPolicy::try_from(record).unwrap();
        assert_eq!(serde_json::to_value(&restored).unwrap(), wire);
        let engine = crate::social::SocialRecord::SocialPolicy(restored);
        let engine_wire = serde_json::to_value(&engine).unwrap();
        assert_eq!(engine_wire["record"], wire);
        assert_eq!(
            serde_json::from_value::<crate::social::SocialRecord>(engine_wire).unwrap(),
            engine
        );
    }
}
