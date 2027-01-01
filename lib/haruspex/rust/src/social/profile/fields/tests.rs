use super::*;
use serde_json::Value;

#[derive(Deserialize)]
struct Case {
    name: String,
    policy: Value,
    facts: Value,
    allowed: Value,
    expected: Value,
}

#[test]
fn shared_profile_disclosure_cases() {
    let cases: Vec<Case> = serde_json::from_str(include_str!(
        "../../../../fixtures/record/social-profile.json"
    ))
    .unwrap();
    for case in cases {
        let policy = serde_json::from_value::<Option<ProfilePolicy>>(case.policy);
        let facts = serde_json::from_value::<Option<ProfileAudienceFacts>>(case.facts);
        let allowed = serde_json::from_value::<Option<Vec<ProfileField>>>(case.allowed);
        let actual = match (policy, facts, allowed) {
            (Ok(policy), Ok(facts), Ok(allowed)) => {
                evaluate_profile_disclosure(policy.as_ref(), facts.as_ref(), allowed.as_deref())
                    .map(|result| {
                        serde_json::json!({
                            "fields": result.fields,
                            "matched_rule_index": result.matched_rule_index,
                        })
                    })
                    .unwrap_or_else(|_| serde_json::json!({"error": true}))
            }
            _ => serde_json::json!({"error": true}),
        };
        assert_eq!(actual, case.expected, "{}", case.name);
    }
}

#[test]
fn shared_profile_extension_disclosure_cases() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../../../fixtures/profile/disclosure.json")).unwrap();
    for case in cases {
        let policy = serde_json::from_value::<ProfilePolicy>(case.policy);
        let facts = serde_json::from_value::<ProfileAudienceFacts>(case.facts);
        let allowed = serde_json::from_value::<Vec<ProfileField>>(case.allowed);
        let actual = match (policy, facts, allowed) {
            (Ok(policy), Ok(facts), Ok(allowed)) => {
                evaluate_profile_disclosure(Some(&policy), Some(&facts), Some(&allowed))
                    .map(|result| {
                        serde_json::json!({
                            "fields": result.fields,
                            "matched_rule_index": result.matched_rule_index,
                        })
                    })
                    .unwrap_or_else(|_| serde_json::json!({"error": true}))
            }
            _ => serde_json::json!({"error": true}),
        };
        assert_eq!(actual, case.expected, "{}", case.name);
    }
}

#[test]
fn default_policy_is_explicit_and_round_trips() {
    let policy = default_profile_policy();
    let facts = ProfileAudienceFacts {
        audiences: vec![ProfileAudience::Requester],
        groups: vec![],
    };
    let all = policy.disclosure[0].fields.clone();
    assert_eq!(
        evaluate_profile_disclosure(Some(&policy), Some(&facts), Some(&all))
            .unwrap()
            .fields,
        all
    );
    assert!(evaluate_profile_disclosure(None, Some(&facts), Some(&all)).is_err());
    let encoded = serde_json::to_value(&policy).unwrap();
    assert_eq!(
        serde_json::from_value::<ProfilePolicy>(encoded).unwrap(),
        policy
    );
    assert!(serde_json::to_value(ProfileAudience::Group("*".into())).is_err());
}

#[derive(Deserialize)]
struct ValidatorCase {
    name: String,
    kind: String,
    value: String,
    accepted: bool,
    normalized: Option<String>,
}

#[test]
fn shared_profile_validator_cases() {
    let cases: Vec<ValidatorCase> =
        serde_json::from_str(include_str!("../../../../fixtures/profile/validators.json")).unwrap();
    for case in cases {
        let result = match case.kind.as_str() {
            "display_name" => validate_display_name(&case.value).map(|value| (true, Some(value))),
            "bio" => validate_bio(&case.value).map(|value| (true, Some(value))),
            "avatar" => validate_avatar(&case.value).map(|_| (true, None)),
            "handle" => validate_handle(&case.value).map(|value| (true, Some(value))),
            kind => panic!("unknown validator fixture kind: {kind}"),
        };
        assert_eq!(result.is_ok(), case.accepted, "{}", case.name);
        if let (Ok((_, normalized)), Some(expected)) = (&result, &case.normalized) {
            assert_eq!(
                normalized.as_deref(),
                Some(expected.as_str()),
                "{}",
                case.name
            );
        }
    }
}

#[test]
fn shared_d21_text_limits() {
    #[derive(Deserialize)]
    struct TextCase {
        name: String,
        kind: String,
        unit: String,
        repeat: usize,
        suffix: String,
        accepted: bool,
    }

    let cases: Vec<TextCase> = serde_json::from_str(include_str!(
        "../../../../fixtures/profile/text-limits.json"
    ))
    .unwrap();
    for case in cases {
        let text = case.unit.repeat(case.repeat) + &case.suffix;
        let accepted = match case.kind.as_str() {
            "bio" => ProfileRules::default()
                .validate_bio(&text)
                .is_ok_and(|bio| bio == text),
            "intro" => {
                let introduction: crate::social::Introduction =
                    serde_json::from_value(serde_json::json!({"name": "guest", "message": text}))
                        .unwrap();
                introduction.validate().is_ok()
            }
            kind => panic!("unknown text limit fixture kind: {kind}"),
        };
        assert_eq!(accepted, case.accepted, "{}", case.name);
    }
}

#[derive(Deserialize)]
struct LimitCase {
    name: String,
    limits: [usize; 4],
    kind: String,
    value: String,
    accepted: bool,
}

#[test]
fn shared_profile_limit_cases() {
    let cases: Vec<LimitCase> =
        serde_json::from_str(include_str!("../../../../fixtures/profile/limits.json")).unwrap();
    for case in cases {
        let [name, bio, lines, avatar] = case.limits;
        let accepted = ProfileRules::new(name, bio, lines, avatar)
            .and_then(|rules| match case.kind.as_str() {
                "display_name" => rules.validate_display_name(&case.value).map(|_| ()),
                "bio" => rules.validate_bio(&case.value).map(|_| ()),
                "avatar" => rules.validate_avatar(&case.value),
                kind => panic!("unknown profile limit fixture kind: {kind}"),
            })
            .is_ok();
        assert_eq!(accepted, case.accepted, "{}", case.name);
    }
}
