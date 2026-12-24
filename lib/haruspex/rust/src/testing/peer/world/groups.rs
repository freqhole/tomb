use serde_json::{json, Value};

use crate::{
    identity::PeerKey,
    peer::{GroupCreateOptions, GroupError, PeerCore},
    protocol::GroupAnswer,
    record::canonical_json,
    testing::peer::{cast_key, cast_signer, CastName, Fields},
};

use super::{display, CoreScenarioPeer};

const COMMANDS: &[&str] = &[
    "createGroup",
    "renameGroup",
    "inviteToGroup",
    "removeGroupMember",
    "deleteGroup",
    "answerGroupInvite",
    "leaveGroup",
    "probeGroup",
];

pub(super) fn is_group_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

impl CoreScenarioPeer {
    pub(super) async fn group_command(
        &self,
        core: &PeerCore,
        command: &str,
        args: &Fields,
    ) -> Result<(), String> {
        let name = args.get("name").and_then(Value::as_str);
        let snapshot = core.snapshot().await.map_err(display)?;
        let identity = snapshot.social.local_peer.clone();
        let groups = snapshot.groups;
        let owned = groups
            .owned
            .iter()
            .find(|entry| entry.body["card"]["name"].as_str() == name);
        let member = groups
            .member_of
            .iter()
            .find(|entry| entry.body["card"]["name"].as_str() == name);
        let invite = groups
            .invites
            .iter()
            .find(|entry| entry.body["card"]["name"].as_str() == name);
        let peer = |field: &str| -> Result<PeerKey, String> {
            let value = args
                .get(field)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("unknown peer for {field}"))?;
            if let Some(name) = CastName::ADDRESSES
                .into_iter()
                .find(|candidate| candidate.as_str() == value)
            {
                return Ok(cast_key(name).clone());
            }
            PeerKey::parse(value).map_err(display)
        };
        let expected = args.get("reason").and_then(Value::as_str);
        match command {
            "createGroup" => {
                let name = name.ok_or("expected a group name")?;
                let options = GroupCreateOptions {
                    description: args
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    accent: args.get("accent").and_then(Value::as_i64),
                };
                check(core.create_group(name, options).await, expected)
            }
            "renameGroup" => {
                let group = owned.ok_or("expected an owned group and a new name")?;
                let group_id = text(&group.body, "groupId")?;
                let new_name = args
                    .get("newName")
                    .and_then(Value::as_str)
                    .ok_or("expected an owned group and a new name")?;
                check(core.rename_group(group_id, new_name).await, expected)
            }
            "inviteToGroup" => {
                let group = owned.ok_or("expected an owned group and a peer")?;
                check(
                    core.invite_to_group(text(&group.body, "groupId")?, peer("to")?)
                        .await,
                    expected,
                )
            }
            "removeGroupMember" => {
                let group = owned.ok_or("expected an owned group and a peer")?;
                check(
                    core.remove_group_member(text(&group.body, "groupId")?, peer("peer")?)
                        .await,
                    expected,
                )
            }
            "deleteGroup" => {
                let group = owned.ok_or("expected an owned group")?;
                check(
                    core.delete_group(text(&group.body, "groupId")?).await,
                    expected,
                )
            }
            "answerGroupInvite" => {
                let invite = invite.ok_or("expected an invitation and answer")?;
                let answer = match args.get("answer").and_then(Value::as_str) {
                    Some("accept") => GroupAnswer::Accept,
                    Some("decline") => GroupAnswer::Decline,
                    _ => return Err("expected an invitation and answer".to_owned()),
                };
                check(
                    core.respond_to_group_invite(text(&invite.body, "inviteId")?, answer)
                        .await,
                    expected,
                )
            }
            "leaveGroup" => {
                let member = member.ok_or("expected a membership")?;
                check(
                    core.leave_group(text(&member.body, "groupId")?).await,
                    expected,
                )
            }
            "probeGroup" => {
                let to = peer("to")?;
                let packets = probe_packets(self.name, &groups, name, args, &to)?;
                super::probe::groups(
                    &self.network,
                    self.options.signer.key(),
                    &identity,
                    &to,
                    &packets,
                )
                .await
            }
            _ => Err("unknown group scenario command".to_owned()),
        }
    }
}

pub(super) fn scenario_view(
    groups: &crate::peer::PeerGroupsSnapshot,
    identity: &PeerKey,
    name_of: impl Fn(&PeerKey) -> Result<String, String>,
) -> Result<Value, String> {
    let owner = name_of(identity)?;
    let owned = groups
        .owned
        .iter()
        .map(|entry| {
            let mut view = card_view(&entry.body["card"], &owner)?;
            view["members"] = json!(entry.body["members"]
                .as_array()
                .ok_or("invalid group member list")?
                .iter()
                .map(|peer| Ok(json!({"peer": name_of(&peer_key(peer)?)?})))
                .collect::<Result<Vec<_>, String>>()?);
            view["pendingInvites"] = json!(entry.body["pending"]
                .as_array()
                .ok_or("invalid pending invitation list")?
                .iter()
                .map(|invite| Ok(json!({"peer": name_of(&peer_key(&invite["peer"])?)?})))
                .collect::<Result<Vec<_>, String>>()?);
            Ok(view)
        })
        .collect::<Result<Vec<_>, String>>()?;
    let member_of = groups
        .member_of
        .iter()
        .map(|entry| {
            card_view(
                &entry.body["card"],
                &name_of(&peer_key(&entry.body["owner"])?)?,
            )
        })
        .collect::<Result<Vec<_>, String>>()?;
    let invites = groups
        .invites
        .iter()
        .map(|entry| {
            card_view(
                &entry.body["card"],
                &name_of(&peer_key(&entry.body["owner"])?)?,
            )
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(json!({ "owned": owned, "memberOf": member_of, "invites": invites }))
}

fn card_view(card: &Value, owner: &str) -> Result<Value, String> {
    let mut view = json!({
        "name": card["name"],
        "owner": owner,
    });
    for field in ["description", "accent"] {
        if let Some(value) = card.get(field) {
            view[field] = value.clone();
        }
    }
    Ok(view)
}

fn probe_packets(
    sender: CastName,
    groups: &crate::peer::PeerGroupsSnapshot,
    name: Option<&str>,
    args: &Fields,
    to: &PeerKey,
) -> Result<Vec<Value>, String> {
    let message = args.get("message").and_then(Value::as_str);
    let start = unsigned(args, "start", 0)?;
    let count = unsigned(args, "count", 1)?;
    let copies = unsigned(args, "copies", 1)?;
    if start > 100 || count == 0 || copies == 0 || count.saturating_mul(copies) > 100 {
        return Err("expected a bounded group probe batch".to_owned());
    }
    let mut result = Vec::new();
    for index in start..start + count {
        let body = match message {
            Some("invite") => json!({
                "type": "haruspex:group-invite",
                "v": 1,
                "invite_id": format!("probe-invite-{index}"),
                "group_id": format!("probe-group-{index}"),
                "card": { "name": format!("probe group {index}") },
            }),
            Some("accept" | "decline" | "leave") => {
                let invite = groups
                    .invites
                    .iter()
                    .find(|entry| entry.body["card"]["name"].as_str() == name)
                    .ok_or("unknown group probe or no matching group")?;
                let mut reply = json!({
                    "type": "haruspex:group-reply",
                    "v": 1,
                    "group_id": invite.body["groupId"],
                    "answer": message,
                });
                if message != Some("leave") {
                    reply["invite_id"] = json!("wrong-invite-id");
                }
                reply
            }
            Some("deleted") => {
                let member = groups
                    .member_of
                    .iter()
                    .find(|entry| entry.body["card"]["name"].as_str() == name)
                    .ok_or("unknown group probe or no matching group")?;
                json!({
                    "type": "haruspex:group-notice",
                    "v": 1,
                    "group_id": member.body["groupId"],
                    "notice": { "kind": "deleted" },
                })
            }
            _ => return Err("unknown group probe or no matching group".to_owned()),
        };
        let signed_for = args
            .get("signedFor")
            .and_then(Value::as_str)
            .and_then(|value| {
                CastName::ADDRESSES
                    .into_iter()
                    .find(|candidate| candidate.as_str() == value)
            })
            .map(|name| cast_key(name).clone())
            .unwrap_or_else(|| to.clone());
        let packet = sign_probe(sender, &signed_for, body)?;
        for _ in 0..copies {
            result.push(packet.clone());
        }
    }
    Ok(result)
}

fn sign_probe(sender: CastName, recipient: &PeerKey, mut body: Value) -> Result<Value, String> {
    let text = canonical_json(&json!([
        "haruspex:groups",
        cast_signer(sender).key(),
        recipient,
        body,
    ]))
    .map_err(display)?;
    body["signature"] =
        serde_json::to_value(cast_signer(sender).sign(text.as_bytes())).map_err(display)?;
    Ok(body)
}

fn unsigned(args: &Fields, key: &str, default: usize) -> Result<usize, String> {
    args.get(key).map_or(Ok(default), |value| {
        value
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or_else(|| "expected a bounded group probe batch".to_owned())
    })
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("invalid {key} in group record"))
}

fn peer_key(value: &Value) -> Result<PeerKey, String> {
    let text = value.as_str().ok_or("invalid peer key in group record")?;
    PeerKey::parse(text).map_err(display)
}

fn check<T>(result: Result<T, GroupError>, expected: Option<&str>) -> Result<(), String> {
    match (expected, result) {
        (None, Ok(_)) => Ok(()),
        (None, Err(error)) => Err(format!("{}: {}", error.code.as_str(), error.detail)),
        (Some(expected), Err(error)) if expected == error.code.as_str() => Ok(()),
        (Some(expected), result) => Err(format!(
            "expected {expected}, got {}",
            match result {
                Ok(_) => "success".to_owned(),
                Err(error) => format!("{}: {}", error.code.as_str(), error.detail),
            }
        )),
    }
}
