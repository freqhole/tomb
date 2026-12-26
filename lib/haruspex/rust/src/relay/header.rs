//! the bytes a seal authenticates for a version 2 item: the canonical json of the relay-visible
//! header. `ttl_ms` and `app` stay out (the relay may clamp the ttl and the app hint is advisory,
//! so authenticating them would make a legitimate clamp break the open); `slot` is in, so a relay
//! cannot move a replace-the-latest item to another slot.

use serde_json::{json, Value};

use crate::record::canonical_json;

const RELAY_HEADER_DOMAIN: &str = "haruspex/relay-header/v1";

/// `target` is the wire text of the put, as sent.
pub fn relay_header_aad(suite: &str, kind: &str, target: &str, slot: Option<&str>) -> Vec<u8> {
    let mut header = json!({
        "domain": RELAY_HEADER_DOMAIN,
        "v": 2,
        "suite": suite,
        "kind": kind,
        "target": target,
    });
    if let Some(slot) = slot {
        header["slot"] = Value::from(slot);
    }
    canonical_json(&header)
        .expect("a header of text and one integer is always canonical")
        .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_header_aad_matches_the_shared_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/relay/v2/header.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let text = |field: &str| case[field].as_str();
            let aad = relay_header_aad(
                text("suite").unwrap(),
                text("kind").unwrap(),
                text("target").unwrap(),
                text("slot"),
            );
            assert_eq!(
                String::from_utf8(aad).unwrap(),
                text("aad").unwrap(),
                "{}",
                case["name"]
            );
        }
    }
}
