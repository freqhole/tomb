//! the short code both screens show: blake3 over the canonical json of the domain, the nonce and both
//! keys; the first four bytes pick four words. equal words mean both sides saw the same offer.

use serde_json::json;

use super::words::LINK_WORDS;
use crate::identity::PeerKey;
use crate::record::canonical_json;

pub const LINK_CODE_DOMAIN: &str = "haruspex/link-code/v1";

pub fn link_code(nonce: &str, existing: &PeerKey, key: &PeerKey) -> [&'static str; 4] {
    let input =
        json!({ "domain": LINK_CODE_DOMAIN, "nonce": nonce, "existing": existing, "key": key });
    let text = canonical_json(&input).expect("strings always serialize");
    let hash = blake3::hash(text.as_bytes());
    let bytes = hash.as_bytes();
    [0, 1, 2, 3].map(|at| LINK_WORDS[usize::from(bytes[at])])
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    #[test]
    fn code_fixture_matches() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/devices/link/code.json")).unwrap();
        assert_eq!(fixture["domain"], LINK_CODE_DOMAIN);
        let words: Vec<&str> = fixture["words"]
            .as_array()
            .unwrap()
            .iter()
            .map(|word| word.as_str().unwrap())
            .collect();
        assert_eq!(words, LINK_WORDS);
        for vector in fixture["vectors"].as_array().unwrap() {
            let key = |field: &str| PeerKey::parse(vector[field].as_str().unwrap()).unwrap();
            let expected: Vec<&str> = vector["words"]
                .as_array()
                .unwrap()
                .iter()
                .map(|word| word.as_str().unwrap())
                .collect();
            let code = link_code(
                vector["nonce"].as_str().unwrap(),
                &key("existing"),
                &key("key"),
            );
            assert_eq!(code.to_vec(), expected, "{}", vector["nonce"]);
        }
    }
}
