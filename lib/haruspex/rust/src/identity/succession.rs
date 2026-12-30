//! pure, pre-freeze succession format. verification here cannot advertise,
//! write anchors, activate devices, or confer roles.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{verify_signature, PeerKey, Signature};
use crate::devices::{
    device_op_id, proves_op, DeviceOp, DeviceSet, DeviceStatus, IdentityRef, OpRejection,
};
use crate::social::UnixMillis;

pub const IDENTITY_SUCCESSION_ENABLED: bool = false;
pub const SUCCESSION_DOMAIN: &str = "haruspex/identity-succession/v1";

/// (carried thing, minimum level and whether protected recovery is also required).
pub const CARRY_OVER: &[(&str, Option<(u8, bool)>)] = &[
    ("friend_continuity", Some((0, false))),
    ("pair_chat_routing", Some((0, false))),
    ("earlier_conversation", Some((0, false))),
    ("app_viewer", Some((0, false))),
    ("app_member", Some((0, false))),
    ("group_member", Some((0, false))),
    ("app_admin", Some((1, false))),
    ("group_admin", Some((1, false))),
    ("group_owner", Some((1, false))),
    ("app_root", Some((1, true))),
    ("group_founder", Some((1, true))),
    ("blocked", None),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct SuccessionStatement {
    pub domain: String,
    #[serde(deserialize_with = "version")]
    pub v: u32,
    #[serde(deserialize_with = "canonical_key")]
    pub source: IdentityRef,
    pub source_frontier: Vec<String>,
    #[serde(deserialize_with = "canonical_keys")]
    pub source_signers: Vec<PeerKey>,
    #[serde(deserialize_with = "canonical_key")]
    pub target: IdentityRef,
    pub target_frontier: Vec<String>,
    #[serde(deserialize_with = "canonical_key")]
    pub target_device: PeerKey,
    pub nonce: String,
    pub not_after: UnixMillis,
}

#[derive(Deserialize)]
struct CanonicalKey(#[serde(deserialize_with = "canonical_key")] PeerKey);

fn canonical_key<'de, D: serde::Deserializer<'de>>(d: D) -> Result<PeerKey, D::Error> {
    use serde::de::Error;
    let text = String::deserialize(d)?;
    let key = PeerKey::parse(&text).map_err(Error::custom)?;
    if key.canonical_text().as_deref() != Ok(text.as_str()) {
        return Err(Error::custom("noncanonical peer key"));
    }
    Ok(key)
}

fn canonical_keys<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<PeerKey>, D::Error> {
    Vec::<CanonicalKey>::deserialize(d).map(|keys| keys.into_iter().map(|key| key.0).collect())
}

fn version<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    u32::try_from(UnixMillis::deserialize(d)?.get()).map_err(serde::de::Error::custom)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct SuccessionEvidence {
    pub scheme: String,
    #[serde(deserialize_with = "version")]
    pub v: u32,
    #[serde(flatten)]
    pub fields: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct SuccessionEnvelope {
    pub statement: SuccessionStatement,
    pub source_sigs: Vec<Signature>,
    pub target_sig: Signature,
    pub evidence: Vec<SuccessionEvidence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum SuccessionVerdict {
    /// level 0 only: non-role continuity, never permission to move a role.
    Accepted,
    Malformed,
    IdMismatch,
    BadSignature,
    SignerNotActive,
    FrontierBehind,
    AnchorNotStanding,
    SuccessionConflict,
    NotFinalized,
}

pub fn succession_statement_bytes(statement: &SuccessionStatement) -> Option<Vec<u8>> {
    fn nonempty_unique<T: Eq + std::hash::Hash>(items: &[T]) -> bool {
        !items.is_empty() && items.iter().collect::<HashSet<_>>().len() == items.len()
    }
    (statement.v == 1
        && statement.domain == SUCCESSION_DOMAIN
        && statement.source != statement.target
        && !statement.nonce.is_empty()
        && nonempty_unique(&statement.source_frontier)
        && nonempty_unique(&statement.target_frontier)
        && nonempty_unique(&statement.source_signers))
    .then(|| {
        let value = serde_json::to_value(statement).ok()?;
        Some(crate::record::canonical_json(&value).ok()?.into_bytes())
    })
    .flatten()
}

fn frontier(ops: &[&DeviceOp], heads: &[String]) -> Option<Vec<DeviceOp>> {
    let by_id: HashMap<_, _> = ops.iter().map(|&op| (op.id.as_str(), op)).collect();
    let mut pending: Vec<_> = heads.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    while let Some(id) = pending.pop() {
        if seen.insert(id) {
            let op = *by_id.get(id)?;
            pending.extend(op.statement.deps.iter().map(String::as_str));
            result.push(op.clone());
        }
    }
    Some(result)
}

fn contains_active(set: &DeviceSet, key: &PeerKey) -> bool {
    !set.retired
        && set
            .devices
            .iter()
            .any(|dev| &dev.key == key && dev.status == DeviceStatus::Active)
}

fn rejection(set: &DeviceSet, op: &DeviceOp) -> Option<OpRejection> {
    set.rejected
        .binary_search_by(|other| other.id.cmp(&op.id))
        .ok()
        .map(|index| set.rejected[index].reason)
}

fn valid_ops<'a>(set: &'a DeviceSet, ops: &'a [&DeviceOp]) -> impl Iterator<Item = &'a DeviceOp> {
    ops.iter()
        .copied()
        .filter(|op| rejection(set, op).is_none())
}

fn anchors<'a>(set: &'a DeviceSet, ops: &'a [&DeviceOp]) -> impl Iterator<Item = &'a DeviceOp> {
    valid_ops(set, ops).filter(|op| {
        op.statement.succession_anchor().is_some() && set.degraded.binary_search(&op.id).is_err()
    })
}

/// inspect a proof without enabling succession. `previously_honored` is only
/// for this exact statement id; a disputed anchor never reactivates its source.
/// the ceremony deadline is not a proof expiry.
pub fn verify_succession(
    id: &str,
    envelope: &SuccessionEnvelope,
    source_ops: &[DeviceOp],
    target_ops: &[DeviceOp],
    previously_honored: bool,
) -> SuccessionVerdict {
    use SuccessionVerdict::*;
    let statement = &envelope.statement;
    let Some(bytes) = succession_statement_bytes(statement) else {
        return Malformed;
    };
    if device_op_id(&bytes) != id {
        return IdMismatch;
    }
    if statement.source_signers.len() != envelope.source_sigs.len()
        || !statement
            .source_signers
            .iter()
            .zip(&envelope.source_sigs)
            .all(|(key, signature)| verify_signature(key, &bytes, signature))
        || !verify_signature(&statement.target_device, &bytes, &envelope.target_sig)
    {
        return BadSignature;
    }
    let preview = |identity: &IdentityRef, ops: &[DeviceOp]| {
        DeviceOp::succession_view(identity, ops, id, &statement.source_signers)
    };
    let source_proved = proved_ops(&statement.source, source_ops);
    let target_proved = proved_ops(&statement.target, target_ops);
    let at_frontier = |identity, ops: &[&DeviceOp], heads: &[String]| {
        let history = frontier(ops, heads)?;
        let set = preview(identity, &history).ok()?;
        same_frontier(&set.heads, heads).then_some((set, history))
    };
    let Some((source_at, seen)) = at_frontier(
        &statement.source,
        &source_proved,
        &statement.source_frontier,
    ) else {
        return FrontierBehind;
    };
    let Some((target_at, _)) = at_frontier(
        &statement.target,
        &target_proved,
        &statement.target_frontier,
    ) else {
        return FrontierBehind;
    };
    if !statement
        .source_signers
        .iter()
        .all(|key| contains_active(&source_at, key))
        || !contains_active(&target_at, &statement.target_device)
    {
        return SignerNotActive;
    }
    let (Ok(source), Ok(target)) = (
        preview(&statement.source, source_ops),
        preview(&statement.target, target_ops),
    ) else {
        return FrontierBehind;
    };
    for (set, ops) in [(&source, &source_proved), (&target, &target_proved)] {
        let standing: HashMap<_, _> = anchors(set, ops)
            .map(|op| {
                (
                    &op.id,
                    op.statement.succession_anchor().unwrap().1.is_some(),
                )
            })
            .collect();
        let outgoing = standing.values().filter(|&&terminal| terminal).count();
        if outgoing > 1 || outgoing == 1 && standing.len() > 1 {
            return SuccessionConflict;
        }
    }
    let target_name = statement
        .target
        .canonical_text()
        .expect("statement encoded");
    let mut source_anchor = false;
    for op in valid_ops(&source, &source_proved) {
        if op.statement.succession_anchor() != Some((id, Some(target_name.as_str())))
            || !same_frontier(&op.statement.deps, &statement.source_frontier)
            || !statement.source_signers.contains(&op.statement.by)
        {
            continue;
        }
        if source.degraded.binary_search(&op.id).is_ok() {
            return if previously_honored {
                SuccessionConflict
            } else {
                AnchorNotStanding
            };
        }
        source_anchor = true;
    }
    let seen: HashSet<_> = seen.iter().map(|op| &op.id).collect();
    if valid_ops(&source, &source_proved).any(|op| {
        !matches!(op.statement.succession_anchor(), Some((_, Some(_)))) && !seen.contains(&op.id)
    }) {
        return FrontierBehind;
    }
    if !source_anchor
        || !anchors(&target, &target_proved).any(|op| {
            op.statement.succession_anchor() == Some((id, None))
                && op.statement.key == statement.source
        })
    {
        NotFinalized
    } else if target.retired {
        SignerNotActive
    } else if [(&source, &source_proved), (&target, &target_proved)]
        .into_iter()
        .any(|(set, ops)| {
            ops.iter().any(|op| {
                matches!(op.statement.succession_anchor(), Some((_, Some(_))))
                    && rejection(set, op) == Some(OpRejection::UnknownDependency)
            })
        })
    {
        FrontierBehind
    } else {
        Accepted
    }
}

fn same_frontier(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && b.iter().collect::<HashSet<_>>() == a.iter().collect()
}

fn proved_ops<'a>(identity: &IdentityRef, ops: &'a [DeviceOp]) -> Vec<&'a DeviceOp> {
    ops.iter().filter(|op| proves_op(identity, op)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{
        create_add_key, create_genesis, create_remove_key, derive_device_set,
        device_op_statement_bytes, DeviceOpError, DeviceOpKind, DeviceOpStatement, NewDevice,
        DEVICE_RULES,
    };
    use crate::protocol::features::{haruspex_features, IDENTITY_SUCCESSION_FEATURE};
    use crate::testing::conformance::devices::Fixture;
    use serde_json::json;

    #[test]
    fn succession_v1_shared_vectors() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/identity/succession-v1.json"))
                .unwrap();
        let devices = Fixture::load();
        let mut ops = HashMap::from([
            ("gd".into(), create_genesis(&devices.signer("d")).unwrap()),
            ("ge".into(), create_genesis(&devices.signer("e")).unwrap()),
        ]);
        let names = |value: &Value| -> Vec<String> {
            serde_json::from_value(value.clone()).unwrap_or_else(|_| {
                assert!(value.is_null());
                Vec::new()
            })
        };
        let mut proofs = HashMap::new();
        for (name, row) in fixture["proofs"].as_object().unwrap() {
            let source = row[0].as_str().unwrap();
            let signer_names = names(&row[2]);
            let target = row[3].as_str().unwrap();
            let id = row[4].as_str().unwrap();
            let dep = |name: &str| {
                if let Some(anchor) = name.strip_prefix("in:") {
                    fixture["proofs"][anchor][6].as_str().unwrap()
                } else {
                    ops.get(name)
                        .map_or_else(|| devices.id(name), |op| op.id.as_str())
                }
            };
            let target_dep = if target == "a" {
                "g".into()
            } else {
                format!("g{target}")
            };
            let wire_key = |name: &str| {
                if let Some(original) = name.strip_prefix("unknown:") {
                    devices.peer(original).canonical_text().unwrap().replacen(
                        "ed25519-v1",
                        "unknown-v1",
                        1,
                    )
                } else {
                    devices.peer(name).canonical_text().unwrap()
                }
            };
            let statement = json!({
                "domain": SUCCESSION_DOMAIN, "v": 1, "source": devices.peer(source),
                "source_frontier": names(&row[1]).iter().map(|name| dep(name)).collect::<Vec<_>>(),
                "source_signers": signer_names.iter().map(|key| wire_key(key)).collect::<Vec<_>>(),
                "target": devices.peer(target), "target_frontier": [dep(&target_dep)],
                "target_device": devices.peer(target), "nonce": fixture["nonce"], "not_after": fixture["not_after"]
            });
            let bytes =
                succession_statement_bytes(&serde_json::from_value(statement.clone()).unwrap())
                    .unwrap();
            assert_eq!(device_op_id(&bytes), id, "{name}");
            if name == "single" {
                assert_eq!(bytes, fixture["canonical"].as_str().unwrap().as_bytes());
            }
            let sign = |name: &str| {
                devices
                    .signer(name.strip_prefix("unknown:").unwrap_or(name))
                    .sign(&bytes)
            };
            proofs.insert(
                name.as_str(),
                json!({
                    "statement": statement,
                    "source_sigs": signer_names.iter().map(|name| sign(name)).collect::<Vec<_>>(),
                    "target_sig": sign(target), "evidence": [],
                }),
            );
            for (index, prefix, identity, by, kind, deps) in [
                (
                    5,
                    "out",
                    source,
                    signer_names[0].as_str(),
                    "succeeded_by",
                    "source_frontier",
                ),
                (6, "in", target, target, "absorbs", "target_frontier"),
            ] {
                let Some(expected) = row[index].as_str() else {
                    continue;
                };
                let mut anchor = json!({
                    "kind": kind, "identity": devices.peer(identity), "key": devices.peer(source),
                    "by": devices.peer(by), "at": 1, "deps": statement[deps], "succession": id
                });
                if prefix == "out" {
                    anchor["target"] = statement["target"].clone();
                    anchor["rules"] = json!(2);
                }
                let statement = serde_json::from_value(anchor.clone()).unwrap();
                let bytes = device_op_statement_bytes(&statement).unwrap();
                let op = DeviceOp {
                    id: device_op_id(&bytes),
                    statement,
                    signature: devices.signer(by).sign(&bytes),
                    accepted: None,
                };
                assert_eq!(op.id, expected, "{prefix}:{name}");
                assert_eq!(serde_json::to_value(&op.statement).unwrap(), anchor);
                ops.insert(format!("{prefix}:{name}"), op);
            }
        }
        let key = devices.peer("a");
        let statement = serde_json::from_value(json!({
            "kind": "future_child", "identity": key, "key": key, "by": key, "at": 2,
            "deps": [&ops["out:single"].id],
        }))
        .unwrap();
        let bytes = device_op_statement_bytes(&statement).unwrap();
        let id = device_op_id(&bytes);
        assert_eq!(id, fixture["terminal_child"].as_str().unwrap());
        ops.insert(
            "terminal_child".into(),
            DeviceOp {
                id,
                statement,
                signature: devices.signer("a").sign(&bytes),
                accepted: None,
            },
        );
        let e = devices.signer("e");
        let identity = e.key();
        let deps = vec![ops["in:single"].id.clone()];
        let at = UnixMillis::new(2).unwrap();
        let statement = DeviceOpStatement::key_change(
            identity,
            identity,
            identity,
            deps.clone(),
            at,
            DeviceOpKind::IdentityRetired,
        );
        let bytes = statement.bytes_for_signing().unwrap();
        ops.insert(
            "retire_target".into(),
            DeviceOp {
                id: device_op_id(&bytes),
                statement,
                signature: e.sign(&bytes),
                accepted: None,
            },
        );
        let b = devices.signer("b");
        let add = create_add_key(identity, &e, NewDevice::Signer(&b), deps, at, None).unwrap();
        let remove = create_remove_key(
            identity,
            &b,
            identity,
            vec![add.id.clone()],
            UnixMillis::new(3).unwrap(),
        )
        .unwrap();
        ops.insert("rotate_add".into(), add);
        ops.insert("rotate_remove".into(), remove);
        let rows = fixture["vectors"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .filter_map(|row| row["n"].as_u64())
                .collect::<std::collections::BTreeSet<_>>(),
            (1..=18).collect()
        );
        for (index, row) in rows.iter().enumerate() {
            let label = format!("vector {} ({index})", row["n"]);
            let proof = row["proof"].as_str().unwrap();
            let expected = row["expected"].as_str().unwrap();
            if expected == "canonical" {
                assert_eq!(proof, "single");
                continue;
            }
            let mut envelope = proofs[proof].clone();
            if let Some(patch) = row["patch"].as_object() {
                envelope["statement"]
                    .as_object_mut()
                    .unwrap()
                    .extend(patch.clone());
            }
            if let Some(target) = row["swap_target"].as_str() {
                envelope["statement"]["target"] = json!(devices.peer(target));
            }
            if !row["signature"].is_null() {
                envelope["source_sigs"][1] = row["signature"].clone();
            }
            if !row["evidence"].is_null() {
                envelope["evidence"] = json!([row["evidence"]]);
            }
            let Ok(decoded) = serde_json::from_value::<SuccessionEnvelope>(envelope.clone()) else {
                assert_eq!(expected, "malformed", "{label}");
                continue;
            };
            assert_eq!(serde_json::to_value(&decoded).unwrap(), envelope, "{label}");
            let log = |field| {
                names(&row[field])
                    .iter()
                    .map(|name| ops.get(name).cloned().unwrap_or_else(|| devices.op(name)))
                    .collect::<Vec<_>>()
            };
            let (source, target) = (log("source"), log("target"));
            if expected == "device_rules_too_new" {
                assert_eq!(DEVICE_RULES, 1);
                assert!(!std::hint::black_box(IDENTITY_SUCCESSION_ENABLED));
                assert!(!haruspex_features().contains_key(IDENTITY_SUCCESSION_FEATURE));
                assert!(
                    matches!(
                        derive_device_set(&decoded.statement.source, &source),
                        Err(DeviceOpError::DeviceRulesTooNew { rules: 2, .. })
                    ),
                    "{label}"
                );
                let baseline = derive_device_set(&decoded.statement.target, &target[..1]).unwrap();
                let ignored = derive_device_set(&decoded.statement.target, &target).unwrap();
                assert_eq!(baseline.devices, ignored.devices, "{label}");
                assert!(
                    !ignored.retired && ignored.degraded.is_empty() && ignored.rejected.is_empty(),
                    "{label}"
                );
            } else {
                if let Some(now) = row["now"].as_i64() {
                    assert!(now > decoded.statement.not_after.get(), "{label}");
                }
                let id = fixture["proofs"][proof][4].as_str().unwrap();
                let verdict =
                    verify_succession(id, &decoded, &source, &target, row["honored"] == true);
                assert_eq!(json!(verdict), expected, "{label}");
            }
        }
    }
}
