//! backup scenario commands: `exportBackup` (a relay-free file, `scope` small or full) and the
//! app copies: `setBackupCopy` (`app`, `on`), `refreshBackupCopies` and `findBackupCopy` (`code`
//! or `codeFrom`). the recovery code a first copy shows once is kept by cast name, so another
//! peer can find the copy with `codeFrom`; the view reports the copies and the last copy found.

use std::{collections::BTreeMap, sync::Mutex};

use serde_json::{json, Value};

use crate::{
    backup::BackupScope,
    peer::{PeerBackupError, PeerCore},
    testing::peer::{CastName, Fields},
};

use super::{display, match_refusal, name_of};

const COMMANDS: &[&str] = &[
    "exportBackup",
    "setBackupCopy",
    "refreshBackupCopies",
    "findBackupCopy",
];

pub(super) fn is_backup_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

#[derive(Default)]
pub(super) struct Stash {
    codes: BTreeMap<CastName, String>,
    found: BTreeMap<CastName, Value>,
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
fn code_arg(stash: &Mutex<Stash>, command: &str, args: &Fields) -> Result<String, String> {
    match (args.get("code"), args.get("codeFrom")) {
        (Some(code), _) => Ok(code.as_str().ok_or("code is text")?.to_owned()),
        (None, Some(from)) => stash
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
    stash: &Mutex<Stash>,
    name: CastName,
    core: &PeerCore,
    command: &str,
    args: &Fields,
) -> Result<(), String> {
    let backup = core.backup();
    match command {
        "exportBackup" => {
            let scope = match args.get("scope").and_then(Value::as_str) {
                None | Some("small") => BackupScope::Small,
                Some("full") => BackupScope::Full,
                Some(_) => return Err("exportBackup scope is small or full".into()),
            };
            check(backup.export_file(scope).await, args).map(|_| ())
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
                stash.lock().unwrap().codes.insert(name, code);
            }
            Ok(())
        }
        "refreshBackupCopies" => check(backup.refresh_copies().await, args).map(|_| ()),
        "findBackupCopy" => {
            let code = code_arg(stash, command, args)?;
            stash.lock().unwrap().found.remove(&name);
            if let Some(found) = check(backup.find_copy(&code).await, args)? {
                let opened = crate::peer::open_backup(&found.bytes, &code).map_err(display)?;
                stash.lock().unwrap().found.insert(
                    name,
                    json!({
                        "hub": name_of(&found.hub)?,
                        "identity": name_of(opened.identity())?,
                        "friends": opened.saved_friends().count(),
                    }),
                );
            }
            Ok(())
        }
        _ => Err(format!("unknown backup command {command}")),
    }
}

pub(super) async fn view(
    stash: &Mutex<Stash>,
    name: CastName,
    core: &PeerCore,
) -> Result<Value, String> {
    let mut view = json!({});
    if let Some(found) = stash.lock().unwrap().found.get(&name) {
        view["found"] = found.clone();
    }
    let copies = core.backup().copies().await.map_err(display)?;
    view["codeStale"] = Value::Bool(copies.code_stale);
    view["recoveryCodeStale"] =
        Value::Bool(core.backup().recovery_code().await.map_err(display)?.stale);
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
                if let Some(saved_at) = copy.saved_at {
                    entry["savedAt"] = Value::from(saved_at);
                }
                if let Some(reason) = &copy.reason {
                    entry["reason"] = Value::from(reason.code());
                }
                Ok(entry)
            })
            .collect::<Result<_, String>>()?,
    );
    Ok(view)
}
