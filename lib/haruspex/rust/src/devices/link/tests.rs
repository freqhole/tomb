use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{Map, Value};

use super::machine::{step_existing_device, step_new_device};
use super::state::{LinkEffect, LinkEvent, LinkState};
use crate::protocol::RegisteredKind;
use crate::social::UnixMillis;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/devices/link/machine.json")).unwrap()
}

fn resolve(value: &Value, keys: &Map<String, Value>) -> Value {
    match value {
        Value::String(text) => keys.get(text).cloned().unwrap_or_else(|| value.clone()),
        Value::Array(items) => Value::Array(items.iter().map(|item| resolve(item, keys)).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, field)| (key.clone(), resolve(field, keys)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn effect_name(effect: &LinkEffect) -> String {
    match effect {
        LinkEffect::Send(message) => {
            format!(
                "send:{}",
                message.message_type().trim_start_matches("haruspex:")
            )
        }
        LinkEffect::Refuse { reason, .. } => {
            format!(
                "refuse:{}",
                serde_json::to_value(reason).unwrap().as_str().unwrap()
            )
        }
        LinkEffect::ShowCode(_) => "show_code".into(),
        LinkEffect::TurnAway { .. } => "turn_away".into(),
        LinkEffect::Check => "check".into(),
        LinkEffect::Dial => "dial".into(),
        LinkEffect::AskGate => "ask_gate".into(),
        LinkEffect::SendAdd => "send_add".into(),
        LinkEffect::VerifyAcceptance { .. } => "verify_acceptance".into(),
        LinkEffect::SendDone => "send_done".into(),
        LinkEffect::Commit => "commit".into(),
        LinkEffect::SignAcceptance { .. } => "sign_acceptance".into(),
        LinkEffect::Install { .. } => "install".into(),
        LinkEffect::Close => "close".into(),
    }
}

fn run<P: DeserializeOwned + Serialize>(
    row: &Value,
    offer: &Value,
    step: impl Fn(LinkState<P>, &LinkEvent, UnixMillis) -> (LinkState<P>, Vec<LinkEffect>),
) {
    let name = &row["name"];
    let mut state = row["state"].as_object().unwrap().clone();
    state.insert("offer".into(), offer.clone());
    let state: LinkState<P> = serde_json::from_value(Value::Object(state)).unwrap();
    let event: LinkEvent = serde_json::from_value(row["event"].clone())
        .unwrap_or_else(|error| panic!("{name}: {error}"));
    let now = UnixMillis::new(row["now"].as_i64().unwrap()).unwrap();
    let (next, effects) = step(state, &event, now);
    let next = serde_json::to_value(&next).unwrap();
    for (field, expected) in row["expect"]["state"].as_object().unwrap() {
        assert_eq!(
            next.get(field).unwrap_or(&Value::Null),
            expected,
            "{name}: {field}"
        );
    }
    let names: Vec<String> = effects.iter().map(effect_name).collect();
    let expected: Vec<String> = row["expect"]["effects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, expected, "{name}");
}

#[test]
fn transition_table_fixture_matches() {
    let fixture = fixture();
    let keys = fixture["keys"].as_object().unwrap();
    let offer = resolve(&fixture["offer"], keys);
    let rows = fixture["rows"].as_array().unwrap();
    assert!(rows.len() > 40);
    for row in rows {
        let row = resolve(row, keys);
        match row["side"].as_str().unwrap() {
            "new" => run(&row, &offer, |state, event, now| {
                let step = step_new_device(state, event, now);
                (step.state, step.effects)
            }),
            "existing" => run(&row, &offer, |state, event, now| {
                let step = step_existing_device(state, event, now);
                (step.state, step.effects)
            }),
            side => panic!("unknown side {side}"),
        }
    }
}
