//! backup scenario commands: `enableBackup`, `disableBackup`, `rotateBackup`, `restoreBackup`,
//! `backupUsage`, `exportBackup` (a relay-free file, `scope` small or full), and the app copies:
//! `setBackupCopy` (`app`, `on`), `refreshBackupCopies` and `findBackupCopy` (`code` or
//! `codeFrom`). the recovery code an enable shows once is kept by cast name, so another peer can
//! restore with `codeFrom`; the view reports the status, usage and the last restore.

use std::{
    collections::BTreeMap,
    sync::{Mutex as SyncMutex, OnceLock},
};

use serde_json::{json, Value};

use crate::{
    backup::BackupScope,
    identity::PeerKey,
    peer::{BackupState, PeerBackupError, PeerCore},
    testing::peer::{cast_key, CastName, Fields},
};

use super::{display, match_refusal, name_of};

const COMMANDS: &[&str] = &[
    "enableBackup",
    "disableBackup",
    "rotateBackup",
    "restoreBackup",
    "backupUsage",
    "exportBackup",
    "setBackupCopy",
    "refreshBackupCopies",
    "findBackupCopy",
];

pub(super) fn is_backup_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

/// the codes enables showed, by cast name, and each peer's last restore.
// assumption (CHAT): a process-wide stash; the backup scenarios run one at a time.
#[derive(Default)]
struct Stash {
    codes: BTreeMap<CastName, String>,
    restored: BTreeMap<CastName, Value>,
    usage: BTreeMap<CastName, Value>,
    found: BTreeMap<CastName, Value>,
}

fn stash() -> &'static SyncMutex<Stash> {
    static STASH: OnceLock<SyncMutex<Stash>> = OnceLock::new();
    STASH.get_or_init(SyncMutex::default)
}

fn refusal(error: &PeerBackupError) -> Value {
    match error.reason() {
        Some(reason) => {
            json!({ "ok": false, "reason": reason.code(), "detail": reason.to_string() })
        }
        None => json!({ "ok": false, "reason": "failed", "detail": error.to_string() }),
    }
}

fn check<T>(result: Result<T, PeerBackupError>, args: &Fields) -> Result<Option<T>, String> {
    let Some(refused) = args.get("refused") else {
        return result.map(Some).map_err(display);
    };
    let actual = match &result {
        Ok(_) => json!({ "ok": true }),
        Err(error) => refusal(error),
    };
    match_refusal(refused, &actual).map(|()| None)
}

fn cast(text: &str) -> Result<CastName, String> {
    CastName::ADDRESSES
        .into_iter()
        .find(|name| name.as_str() == text)
        .ok_or_else(|| format!("unknown cast name {text}"))
}

/// `code`, or the code `codeFrom` was last shown.
fn code_arg(command: &str, args: &Fields) -> Result<String, String> {
    match (args.get("code"), args.get("codeFrom")) {
        (Some(code), _) => Ok(code.as_str().ok_or("code is text")?.to_owned()),
        (None, Some(from)) => stash()
            .lock()
            .unwrap()
            .codes
            .get(&cast(from.as_str().ok_or("codeFrom is a cast name")?)?)
            .cloned()
            .ok_or_else(|| "no recovery code shown for that peer".to_owned()),
        (None, None) => Err(format!("{command} needs code or codeFrom")),
    }
}

pub(super) async fn command(
    name: CastName,
    core: &PeerCore,
    command: &str,
    args: &Fields,
) -> Result<(), String> {
    let backup = core.backup();
    match command {
        "enableBackup" | "rotateBackup" => {
            let result = if command == "enableBackup" {
                let hub = args
                    .get("hub")
                    .and_then(Value::as_str)
                    .map(|hub| cast(hub).map(|hub| cast_key(hub).clone()))
                    .transpose()?;
                backup.enable(hub).await
            } else {
                backup.rotate().await
            };
            if let Some(code) = check(result, args)?.and_then(|enabled| enabled.recovery_code) {
                stash().lock().unwrap().codes.insert(name, code);
            }
            Ok(())
        }
        "backupUsage" => {
            let result = backup.usage().await;
            if let Some(usage) = check(result, args)? {
                if args
                    .get("expectHubCount")
                    .and_then(Value::as_u64)
                    .is_some_and(|count| usage.hubs.len() as u64 != count)
                {
                    return Err("unexpected number of backup hubs".into());
                }
                for hub in &usage.hubs {
                    if hub.used
                        != hub
                            .datasets
                            .iter()
                            .map(|dataset| dataset.bytes)
                            .sum::<u64>()
                    {
                        return Err("backup usage total does not match dataset sizes".into());
                    }
                    if hub.allowed.is_some_and(|allowed| allowed < hub.used) {
                        return Err("backup allowance is below usage".into());
                    }
                    if args.get("expectNoLimit") == Some(&Value::Bool(true))
                        && hub.allowed.is_some()
                    {
                        return Err("unexpected backup allowance".into());
                    }
                    if let Some(expected) = args.get("expectDatasets").and_then(Value::as_array) {
                        let names = hub
                            .datasets
                            .iter()
                            .map(|dataset| dataset.name.as_str())
                            .collect::<Vec<_>>();
                        if names
                            != expected
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                        {
                            return Err("unexpected backup dataset names".into());
                        }
                    }
                }
                let mut value = serde_json::to_value(usage).map_err(display)?;
                if let Some(hubs) = value.get_mut("hubs").and_then(Value::as_array_mut) {
                    for hub in hubs {
                        if let Some(key) = hub.get("hub").and_then(Value::as_str) {
                            hub["hub"] =
                                Value::String(name_of(&PeerKey::parse(key).map_err(display)?)?);
                        }
                    }
                }
                stash().lock().unwrap().usage.insert(name, value);
            }
            Ok(())
        }
        "disableBackup" => backup.disable().await.map(|_| ()).map_err(display),
        "exportBackup" => {
            let scope = match args.get("scope").and_then(Value::as_str) {
                None | Some("small") => BackupScope::Small,
                Some("full") => BackupScope::Full,
                Some(_) => return Err("exportBackup scope is small or full".into()),
            };
            check(backup.export_file(scope).await, args).map(|_| ())
        }
        "restoreBackup" => {
            let code = code_arg(command, args)?;
            stash().lock().unwrap().restored.remove(&name);
            if let Some(restored) = check(backup.restore(&code).await, args)? {
                let identity = restored
                    .datasets
                    .get("identity")
                    .and_then(|identity| identity.get("key")?.as_str())
                    .and_then(|key| PeerKey::parse(key).ok())
                    .map(|key| name_of(&key))
                    .transpose()?;
                stash().lock().unwrap().restored.insert(
                    name,
                    json!({
                        "identity": identity,
                        "friends": restored.friends,
                        "generation": restored.generation,
                        "datasets": restored.datasets.keys().collect::<Vec<_>>(),
                    }),
                );
            }
            Ok(())
        }
        "setBackupCopy" => {
            let app = args
                .get("app")
                .and_then(Value::as_str)
                .ok_or("setBackupCopy needs app")?;
            let on = args.get("on").and_then(Value::as_bool).unwrap_or(true);
            if let Some(code) = check(backup.set_copy(app, on).await, args)?
                .and_then(|changed| changed.recovery_code)
            {
                stash().lock().unwrap().codes.insert(name, code);
            }
            Ok(())
        }
        "refreshBackupCopies" => check(backup.refresh_copies().await, args).map(|_| ()),
        "findBackupCopy" => {
            let code = code_arg(command, args)?;
            stash().lock().unwrap().found.remove(&name);
            if let Some(found) = check(backup.find_copy(&code).await, args)? {
                let opened = crate::peer::open_backup(&found.bytes, &code).map_err(display)?;
                stash().lock().unwrap().found.insert(
                    name,
                    json!({ "hub": name_of(&found.hub)?, "identity": name_of(opened.identity())? }),
                );
            }
            Ok(())
        }
        _ => Err(format!("unknown backup command {command}")),
    }
}

pub(super) async fn view(name: CastName, core: &PeerCore) -> Result<Value, String> {
    let status = core.backup().status().await.map_err(display)?;
    let mut view = json!({
        "state": match status.state {
            BackupState::On => "on",
            BackupState::Off => "off",
            BackupState::OptedOut => "opted_out",
            BackupState::NoHub => "no_hub",
        },
        "hub": status.hub.as_ref().map(name_of).transpose()?,
        "seq": status.seq,
        "generation": status.generation,
        "pending": status.pending,
    });
    if let Some(reason) = &status.reason {
        view["reason"] = Value::from(reason.code());
    }
    if let Some(usage) = stash().lock().unwrap().usage.get(&name) {
        view["usage"] = usage.clone();
    }
    if let Some(restored) = stash().lock().unwrap().restored.get(&name) {
        view["restored"] = restored.clone();
    }
    if let Some(found) = stash().lock().unwrap().found.get(&name) {
        view["found"] = found.clone();
    }
    let copies = core.backup().copies().await.map_err(display)?;
    view["codeStale"] = Value::Bool(copies.code_stale);
    view["copies"] = Value::Array(
        copies
            .copies
            .iter()
            .map(|copy| {
                let mut entry = json!({
                    "app": copy.app,
                    "hub": name_of(&copy.hub)?,
                    "state": serde_json::to_value(copy.state).map_err(display)?,
                });
                if let Some(reason) = &copy.reason {
                    entry["reason"] = Value::from(reason.code());
                }
                Ok(entry)
            })
            .collect::<Result<_, String>>()?,
    );
    Ok(view)
}
