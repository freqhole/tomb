//! the bytes a write key `W` signs to bind, replace or retract a backup slot at one relay, and a
//! device key signs to have a relay forget it. the relay's own key is in them, so a proof
//! captured at one relay does nothing at another.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::record::canonical_json;

const PUT_DOMAIN: &str = "haruspex/backup-put/v1";
const RETRACT_DOMAIN: &str = "haruspex/backup-retract/v1";
const FORGET_DOMAIN: &str = "haruspex/relay-forget/v1";

/// `relay` is the relay's peer key text; `header_aad` is [`super::relay_header_aad`] of the put;
/// `write_pub` is present only on a put that binds the slot. `None` when `seq` is past the safe
/// integer range.
pub fn put_proof_bytes(
    relay: &str,
    header_aad: &[u8],
    payload: &[u8],
    seq: u64,
    write_pub: Option<&str>,
) -> Option<Vec<u8>> {
    let mut proof = json!({
        "domain": PUT_DOMAIN,
        "relay": relay,
        "header": hex::encode(Sha256::digest(header_aad)),
        "payload": hex::encode(Sha256::digest(payload)),
        "seq": seq,
    });
    if let Some(write_pub) = write_pub {
        proof["write_pub"] = Value::from(write_pub);
    }
    canonical_json(&proof).ok().map(String::into_bytes)
}

/// `locator` is the target's full wire text, `locator:<hex>`.
// assumption (CHAT): contract 4.6 names `locator` without its form; the wire text keeps one
// spelling per locator, as the target does.
pub fn retract_proof_bytes(relay: &str, locator: &str, seq: u64) -> Option<Vec<u8>> {
    canonical_json(&json!({
        "domain": RETRACT_DOMAIN,
        "relay": relay,
        "locator": locator,
        "seq": seq,
    }))
    .ok()
    .map(String::into_bytes)
}

/// what a device key signs so `relay` drops and refuses what it holds for that device.
pub fn forget_proof_bytes(relay: &str, device: &str) -> Option<Vec<u8>> {
    canonical_json(&json!({ "domain": FORGET_DOMAIN, "relay": relay, "device": device }))
        .ok()
        .map(String::into_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::signing::{base64url_decode, Ed25519Signer};
    use crate::relay::relay_header_aad;

    fn seed(case: &Value) -> [u8; 32] {
        let mut seed = [0u8; 32];
        hex::decode_to_slice(case["seed"].as_str().unwrap(), &mut seed).unwrap();
        seed
    }

    #[test]
    fn proof_bytes_and_signatures_match_the_shared_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/relay/backup/proofs.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let text = |field: &str| case[field].as_str();
            let seq = case["seq"].as_u64().unwrap();
            let signer = Ed25519Signer::from_seed(&seed(case));
            let write_pub = signer.key().canonical_text().unwrap();
            let bytes = match text("op").unwrap() {
                "put" => {
                    let aad = relay_header_aad(
                        text("suite").unwrap(),
                        text("kind").unwrap(),
                        text("target").unwrap(),
                        text("slot"),
                    );
                    let payload = base64url_decode(text("payload").unwrap()).unwrap();
                    let bind = case["bind"].as_bool().unwrap();
                    put_proof_bytes(
                        text("relay").unwrap(),
                        &aad,
                        &payload,
                        seq,
                        bind.then_some(write_pub.as_str()),
                    )
                }
                _ => retract_proof_bytes(text("relay").unwrap(), text("target").unwrap(), seq),
            }
            .unwrap();
            let name = &case["name"];
            assert_eq!(text("writePub").unwrap(), write_pub, "{name}");
            assert_eq!(
                String::from_utf8(bytes.clone()).unwrap(),
                text("bytes").unwrap(),
                "{name}"
            );
            assert_eq!(signer.sign(&bytes).value, text("sig").unwrap(), "{name}");
        }
    }

    #[test]
    fn forget_bytes_and_signature_match_the_shared_fixture() {
        let case: Value =
            serde_json::from_str(include_str!("../../fixtures/relay/v2/forget.json")).unwrap();
        let signer = Ed25519Signer::from_seed(&seed(&case));
        let device = signer.key().canonical_text().unwrap();
        assert_eq!(case["device"], device.as_str());
        let bytes = forget_proof_bytes(case["relay"].as_str().unwrap(), &device).unwrap();
        assert_eq!(String::from_utf8(bytes.clone()).unwrap(), case["bytes"]);
        assert_eq!(signer.sign(&bytes).value, case["sig"]);
    }
}
