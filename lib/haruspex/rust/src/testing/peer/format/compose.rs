//! named setup blocks and opt-in variations for the shared scenario format.
//!
//! a block is a plain file under `fixtures/scenarios/blocks/<name>.json` with `name`, `cast`,
//! optional `peers` and `steps`. a scenario lists `use: [..]` to start from those blocks: casts
//! join (the scenario's own order first), peer setups merge and must not disagree, and block
//! steps run in `use` order before the scenario's own steps. a variation rewrites an expanded
//! scenario the same way in every runtime.

use std::{fs, path::Path};

use serde_json::{json, Map, Value};

use super::super::CastName;

const BLOCKS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/scenarios/blocks");

/// an opt-in rewrite of a scenario; `unsupported` explains why a runner skips it today.
#[derive(Debug, Clone, Copy)]
pub struct Variation {
    pub name: &'static str,
    pub unsupported: Option<&'static str>,
}

const RELAY_HUB_JOIN: &str = "needs relay hub join: today a hub only holds for friends it \
    admitted through an app knock, which would change the scenario's friend lists";

pub const VARIATIONS: &[Variation] = &[
    Variation {
        name: "through-relay-hub",
        unsupported: Some(RELAY_HUB_JOIN),
    },
    Variation {
        name: "two-hubs",
        unsupported: Some(RELAY_HUB_JOIN),
    },
    Variation {
        name: "one-older-peer",
        unsupported: None,
    },
    Variation {
        name: "one-silent-peer",
        unsupported: None,
    },
];

pub fn variation(name: &str) -> Option<&'static Variation> {
    VARIATIONS.iter().find(|variation| variation.name == name)
}

/// replaces `use` with the listed blocks' cast, peers and steps.
pub fn expand(mut scenario: Value) -> Result<Value, String> {
    let object = scenario
        .as_object_mut()
        .ok_or("scenario must be a JSON object")?;
    let Some(uses) = object.remove("use") else {
        return Ok(scenario);
    };
    let names = uses
        .as_array()
        .ok_or("use must be a list of block names")?
        .iter()
        .map(|name| name.as_str().ok_or("use must be a list of block names"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut cast = take_list(object, "cast")?;
    let mut peers = match object.remove("peers") {
        Some(Value::Object(peers)) => peers,
        Some(_) => return Err("peers must be an object".into()),
        None => Map::new(),
    };
    let mut steps = Vec::new();
    for (index, name) in names.iter().enumerate() {
        if names[..index].contains(name) {
            return Err(format!("block {name} is listed twice"));
        }
        let mut block = read_block(name)?;
        for address in take_list(&mut block, "cast")? {
            if !cast.contains(&address) {
                cast.push(address);
            }
        }
        if let Some(block_peers) = block.remove("peers") {
            merge(&mut peers, block_peers, &format!("block {name}"), "peers")?;
        }
        steps.extend(take_list(&mut block, "steps")?);
    }
    steps.extend(take_list(object, "steps")?);
    object.insert("cast".into(), Value::Array(cast));
    if !peers.is_empty() {
        object.insert("peers".into(), Value::Object(peers));
    }
    object.insert("steps".into(), Value::Array(steps));
    Ok(scenario)
}

/// the older wire form does not send `expiresAt`, `requestDeadline` or `apps`, so a peer whose
/// `sends` fault alters one of them has nothing left to alter once it is older.
const STRIPPED_FAULTS: &[&str] = &["tampered-deadline", "malformed-apps"];

/// applies one supported variation to an expanded scenario; the inner `Err` says why a runner
/// skips it (it does not fit the cast, or it would undo the scenario's own fault).
pub fn apply(variation: &str, mut scenario: Value) -> Result<Result<Value, &'static str>, String> {
    let object = scenario
        .as_object_mut()
        .ok_or("scenario must be a JSON object")?;
    let cast: Vec<String> = object
        .get("cast")
        .and_then(Value::as_array)
        .ok_or("scenario needs a cast")?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    match variation {
        "one-older-peer" => {
            let Some(older) = cast.iter().filter(|address| !address.contains('.')).nth(1) else {
                return Ok(Err("does not fit this cast: one person"));
            };
            let setup = object
                .entry("peers")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or("peers must be an object")?
                .entry(older.as_str())
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or("peer setup must be an object")?;
            if setup
                .get("sends")
                .and_then(Value::as_str)
                .is_some_and(|sends| STRIPPED_FAULTS.contains(&sends))
            {
                return Ok(Err(
                    "the older peer's sends fault alters a field the older wire form does not send",
                ));
            }
            setup.insert("previous".into(), Value::Bool(true));
        }
        "one-silent-peer" => {
            let Some(silent) = CastName::ALL.iter().map(|name| name.as_str()).find(|name| {
                !cast
                    .iter()
                    .any(|address| address.split('.').next() == Some(*name))
            }) else {
                return Ok(Err(
                    "does not fit this cast: every cast member is already used",
                ));
            };
            object
                .get_mut("cast")
                .and_then(Value::as_array_mut)
                .ok_or("scenario needs a cast")?
                .push(json!(silent));
            object
                .get_mut("steps")
                .and_then(Value::as_array_mut)
                .ok_or("scenario needs steps")?
                .push(json!({
                    "peer": silent,
                    "expect": {"friends": {"$length": 0}, "requests": {"incoming": {"$length": 0}}},
                }));
        }
        other => match variation_unsupported(other) {
            Some(reason) => return Err(format!("{other} is not supported yet: {reason}")),
            None => return Err(format!("unknown variation {other}")),
        },
    }
    Ok(Ok(scenario))
}

fn variation_unsupported(name: &str) -> Option<&'static str> {
    variation(name).and_then(|variation| variation.unsupported)
}

fn read_block(name: &str) -> Result<Map<String, Value>, String> {
    let path = Path::new(BLOCKS).join(format!("{name}.json"));
    let text = fs::read_to_string(&path).map_err(|_| format!("unknown block {name}"))?;
    let Value::Object(block) =
        serde_json::from_str(&text).map_err(|error| format!("block {name}: {error}"))?
    else {
        return Err(format!("block {name} must be a JSON object"));
    };
    if block.get("name").and_then(Value::as_str) != Some(name) {
        return Err(format!("block {name} must be named {name}"));
    }
    if let Some(key) = block
        .keys()
        .find(|key| !matches!(key.as_str(), "name" | "cast" | "peers" | "steps"))
    {
        return Err(format!("block {name} has unsupported field {key}"));
    }
    Ok(block)
}

fn take_list(object: &mut Map<String, Value>, key: &str) -> Result<Vec<Value>, String> {
    match object.remove(key) {
        Some(Value::Array(list)) => Ok(list),
        Some(_) => Err(format!("{key} must be a list")),
        None => Ok(Vec::new()),
    }
}

fn merge(
    into: &mut Map<String, Value>,
    from: Value,
    source: &str,
    path: &str,
) -> Result<(), String> {
    let Value::Object(from) = from else {
        return Err(format!("{source}: {path} must be an object"));
    };
    for (key, value) in from {
        let path = format!("{path}.{key}");
        match (into.get_mut(&key), value) {
            (None, value) => {
                into.insert(key, value);
            }
            (Some(Value::Object(existing)), value @ Value::Object(_)) => {
                merge(existing, value, source, &path)?;
            }
            (Some(existing), value) if *existing == value => {}
            (Some(_), _) => {
                return Err(format!(
                    "{source} conflicts with an earlier setting at {path}"
                ))
            }
        }
    }
    Ok(())
}
