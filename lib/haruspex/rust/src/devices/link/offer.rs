use crate::{
    identity::signing::{base64url_decode, base64url_encode},
    record::canonical_json,
    social::UnixMillis,
};

use super::{messages::valid_nonce, LinkFailure, LinkOffer};

const PREFIX: &str = "hx-link:";
const MAX_BYTES: usize = 1024;

pub(crate) fn encode_offer(offer: &LinkOffer) -> Result<String, LinkFailure> {
    let bad = LinkFailure::BadOffer;
    if offer.v != 1
        || !valid_nonce(&offer.nonce)
        || offer.dial.len() > 8
        || offer
            .dial
            .iter()
            .any(|entry| !(1..=256).contains(&entry.encode_utf16().count()))
    {
        return Err(bad);
    }
    let json = canonical_json(&serde_json::to_value(offer).map_err(|_| bad)?).map_err(|_| bad)?;
    let text = format!("{PREFIX}{}", base64url_encode(json.as_bytes()));
    (text.len() <= MAX_BYTES).then_some(text).ok_or(bad)
}

pub(crate) fn parse_offer(text: &str, now: UnixMillis) -> Result<LinkOffer, LinkFailure> {
    let bad = LinkFailure::BadOffer;
    if text.len() > MAX_BYTES {
        return Err(bad);
    }
    let bytes = base64url_decode(text.strip_prefix(PREFIX).ok_or(bad)?).ok_or(bad)?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| bad)?;
    let json = canonical_json(&value).map_err(|_| bad)?;
    if format!("{PREFIX}{}", base64url_encode(json.as_bytes())) != text {
        return Err(bad);
    }
    let offer: LinkOffer = serde_json::from_value(value).map_err(|_| bad)?;
    encode_offer(&offer)?;
    if now >= offer.expires_at {
        return Err(LinkFailure::Expired);
    }
    Ok(offer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn offer_accepts_bare_key_and_keeps_canonical_json_check() {
        let bare = "AB".repeat(32);
        let value = json!({
            "dial": [],
            "expiresAt": 2000,
            "key": format!(" {bare} "),
            "nonce": "CQkJCQkJCQkJCQkJCQkJCQ",
            "v": 1
        });
        let text = format!(
            "{PREFIX}{}",
            base64url_encode(canonical_json(&value).unwrap().as_bytes())
        );
        let offer = parse_offer(&text, UnixMillis::new(1000).unwrap()).unwrap();
        assert_eq!(
            offer.key.canonical_text().unwrap(),
            format!("ed25519-v1:{}", bare.to_lowercase())
        );
        let noncanonical = format!(
            "{PREFIX}{}",
            base64url_encode(serde_json::to_string_pretty(&value).unwrap().as_bytes())
        );
        assert!(parse_offer(&noncanonical, UnixMillis::new(1000).unwrap()).is_err());
    }
}
