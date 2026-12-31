//! the signed admission request carried inside the seal. one immutable logical intent names
//! the request (id, authority and app, op, applicant, device, original deadline) and commits to
//! the full text; a separately signed delivery view carries the text actually sent, marked when
//! it was shortened, and binds it to one seal header. the full text stays with the applicant and
//! the direct leg; only text whose commitment matches may enrich a shortened copy.
//! pure: no store, wire or transport.

use std::collections::HashSet;

use serde::{
    de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{
    Refusal, Scope, CREATED_OFFSET, HEADER_BYTES, KEM_BYTES, MAX_LIFETIME_MS, MAX_SEALED_BYTES,
    TAG_BYTES,
};
use crate::{
    acl::Role,
    devices::{derive_device_set, DeviceOp, DeviceStatus},
    identity::{signing::base64url_encode, verify_signature, PeerKey, Signature},
    record::canonical_json,
    social::ContactProfile,
};

pub(crate) const VERSION: u8 = 1;
/// the ext key a direct invite or knock request carries its signed intent under.
pub(crate) const EXT_KEY: &str = "haruspex.admission-intent";
const INTENT_DOMAIN: &str = "haruspex/admission-intent/v1";
const TEXT_DOMAIN: &str = "haruspex/admission-text/v1";
const VIEW_DOMAIN: &str = "haruspex/admission-view/v1";
/// the plaintext room inside one sealed copy.
pub(crate) const MAX_PLAINTEXT_BYTES: usize =
    MAX_SEALED_BYTES - HEADER_BYTES - KEM_BYTES - TAG_BYTES;
/// the direct request introduction limit, in unicode scalars.
pub(crate) const MAX_MESSAGE_CHARS: usize = 1_000;
const MAX_ID_BYTES: usize = 64;
const MAX_APP_BYTES: usize = 128;
const MAX_CODE_BYTES: usize = 256;
const MAX_PROOF_OPS: usize = crate::protocol::codec::MAX_FRIEND_AUTHORITY;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Op {
    Knock,
    Redeem,
}

/// the immutable logical request. every resend, reseal and shortened copy carries it unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Intent {
    pub(crate) v: u8,
    pub(crate) id: String,
    pub(crate) authority: PeerKey,
    pub(crate) app: String,
    pub(crate) op: Op,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) role: Option<Role>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) code: Option<String>,
    pub(crate) applicant: PeerKey,
    pub(crate) device: PeerKey,
    pub(crate) deadline_ms: u64,
    /// hex sha256 of the domain-separated canonical full text.
    pub(crate) commitment: String,
}

/// the request text as the applicant wrote it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Text {
    pub(crate) card: Option<ContactProfile>,
    pub(crate) message: String,
}

impl Text {
    /// the commitment the intent carries; the authority recomputes it from direct full text.
    pub(crate) fn commitment(&self) -> String {
        let text = canonical_json(&json!({
            "domain": TEXT_DOMAIN,
            "card": self.card,
            "message": self.message,
        }))
        .expect("a card and a string always serialize");
        hex::encode(Sha256::digest(text.as_bytes()))
    }

    fn valid(&self) -> bool {
        self.message.chars().count() <= MAX_MESSAGE_CHARS
            && self
                .card
                .as_ref()
                .is_none_or(|card| card.for_request().as_ref() == Some(card))
    }
}

/// the sealed plaintext: the intent and its signature, the text actually carried, and the
/// device proof exactly as the applicant holds it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Delivery {
    v: u8,
    intent: Intent,
    intent_sig: Signature,
    shortened: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    card: Option<ContactProfile>,
    message: String,
    proof: Vec<DeviceOp>,
    view_sig: Signature,
}

/// a validated request copy, ready for the authority's own admission checks.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Opened {
    pub(crate) intent: Intent,
    pub(crate) shortened: bool,
    pub(crate) text: Text,
    pub(crate) proof: Vec<DeviceOp>,
}

/// what the sender's chooser decided.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Chosen {
    /// the full text fits.
    Full(Vec<u8>),
    /// the bio, then the message, were cut to fit; the copy is marked shortened.
    Shortened {
        plaintext: Vec<u8>,
        bio_chars: usize,
        message_chars: usize,
    },
    /// the proof and signed evidence alone do not fit; wait for direct contact.
    Wait,
}

/// the signed intent beside a direct request; the direct request itself carries the full text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Carried {
    pub(crate) intent: Intent,
    pub(crate) intent_sig: Signature,
}

/// what the transport and the direct request already establish about a carried intent.
pub(crate) struct Direct<'a> {
    pub(crate) scope: &'a Scope,
    pub(crate) op: Op,
    pub(crate) role: Option<crate::acl::Role>,
    pub(crate) code: Option<&'a str>,
    pub(crate) applicant: &'a PeerKey,
    pub(crate) device: &'a PeerKey,
}

impl Carried {
    /// checks the intent against the authenticated direct request and the full text it carries:
    /// the same app, operation, code or role, applicant and transport device, a live deadline
    /// within the request lifetime, the device's signature and the text commitment.
    pub(crate) fn verify(
        &self,
        direct: &Direct<'_>,
        text: &Text,
        now_ms: u64,
    ) -> Result<&Intent, Refusal> {
        let intent = &self.intent;
        if !intent.valid(direct.scope)
            || !text.valid()
            || intent.op != direct.op
            || intent.role != direct.role
            || intent.code.as_deref() != direct.code
            || &intent.applicant != direct.applicant
            || &intent.device != direct.device
        {
            return Err(Refusal::Schema);
        }
        if now_ms >= intent.deadline_ms || intent.deadline_ms - now_ms > MAX_LIFETIME_MS {
            return Err(Refusal::Time);
        }
        if !verify_signature(&intent.device, &intent.signing_bytes()?, &self.intent_sig) {
            return Err(Refusal::Signature);
        }
        if text.commitment() != intent.commitment {
            return Err(Refusal::Commitment);
        }
        Ok(intent)
    }
}

impl Intent {
    /// the dedupe ledger's view of this request; `full` says whether the copy carried the
    /// full text (a direct request always does).
    pub(crate) fn claim(&self, full: bool) -> crate::acl::AdmissionClaim {
        crate::acl::AdmissionClaim {
            app: self.app.clone(),
            applicant: self.applicant.clone(),
            op: match self.op {
                Op::Knock => "knock",
                Op::Redeem => "redeem",
            },
            request_id: self.id.clone(),
            fingerprint: self.fingerprint(),
            full,
            deadline_ms: i64::try_from(self.deadline_ms).unwrap_or(i64::MAX),
        }
    }

    /// the request without its signing device: two copies with the same fingerprint are the
    /// same request, even when another linked device of the applicant signed one of them.
    pub(crate) fn fingerprint(&self) -> String {
        let mut intent = serde_json::to_value(self).expect("an intent always serializes");
        intent
            .as_object_mut()
            .expect("an intent is an object")
            .remove("device");
        let text = canonical_json(&json!({ "domain": INTENT_DOMAIN, "intent": intent }))
            .expect("an intent always serializes");
        hex::encode(Sha256::digest(text.as_bytes()))
    }

    pub(crate) fn signing_bytes(&self) -> Result<Vec<u8>, Refusal> {
        let intent = serde_json::to_value(self).map_err(|_| Refusal::Schema)?;
        canonical_json(&json!({ "domain": INTENT_DOMAIN, "intent": intent }))
            .map(String::into_bytes)
            .map_err(|_| Refusal::Schema)
    }

    pub(crate) fn valid(&self, scope: &Scope) -> bool {
        let bounded = |text: &str, max| !text.is_empty() && text.len() <= max;
        let op = match self.op {
            Op::Knock => self.code.is_none(),
            Op::Redeem => {
                self.role.is_none()
                    && self
                        .code
                        .as_deref()
                        .is_some_and(|code| bounded(code, MAX_CODE_BYTES))
            }
        };
        self.v == VERSION
            && op
            && bounded(&self.id, MAX_ID_BYTES)
            && self.id.bytes().all(|byte| byte.is_ascii_graphic())
            && bounded(&self.app, MAX_APP_BYTES)
            && self.authority == scope.endpoint
            && self.app == scope.app
            && self.commitment.len() == 64
            && self
                .commitment
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    }
}

fn view_bytes(
    header: &[u8],
    intent_sig: &Signature,
    shortened: bool,
    text: &Text,
) -> Result<Vec<u8>, Refusal> {
    canonical_json(&json!({
        "domain": VIEW_DOMAIN,
        "sealHeader": base64url_encode(header),
        "intentSig": intent_sig,
        "shortened": shortened,
        "card": text.card,
        "message": text.message,
    }))
    .map(String::into_bytes)
    .map_err(|_| Refusal::Schema)
}

fn encode(
    intent: &Intent,
    intent_sig: &Signature,
    shortened: bool,
    text: &Text,
    proof: &[DeviceOp],
    header: &[u8],
    sign: &dyn Fn(&[u8]) -> Signature,
) -> Result<Vec<u8>, Refusal> {
    let view_sig = sign(&view_bytes(header, intent_sig, shortened, text)?);
    serde_json::to_vec(&Delivery {
        v: VERSION,
        intent: intent.clone(),
        intent_sig: intent_sig.clone(),
        shortened,
        card: text.card.clone(),
        message: text.message.clone(),
        proof: proof.to_vec(),
        view_sig,
    })
    .map_err(|_| Refusal::Schema)
}

/// the full text if it fits the final encoding; otherwise the longest bio prefix with the full
/// message, then no bio and the longest message prefix. the intent, its signature and the proof
/// are never cut. `sign` is the applicant device's signer.
pub(crate) fn choose(
    intent: &Intent,
    full: &Text,
    proof: &[DeviceOp],
    header: &[u8],
    sign: &dyn Fn(&[u8]) -> Signature,
) -> Result<Chosen, Refusal> {
    if intent.commitment != full.commitment() || !full.valid() {
        return Err(Refusal::Schema);
    }
    let intent_sig = sign(&intent.signing_bytes()?);
    let plaintext = encode(intent, &intent_sig, false, full, proof, header, sign)?;
    if plaintext.len() <= MAX_PLAINTEXT_BYTES {
        return Ok(Chosen::Full(plaintext));
    }
    let bio = full
        .card
        .as_ref()
        .and_then(|card| card.bio.clone())
        .unwrap_or_default();
    let with = |bio: &str, message: &str| -> Result<Vec<u8>, Refusal> {
        let card = full.card.clone().map(|card| ContactProfile {
            bio: Some(bio.to_owned()),
            ..card
        });
        let text = Text {
            // a cut bio is renormalized the same way the authority will check it.
            card: card.map(|card| {
                card.for_request()
                    .unwrap_or(ContactProfile { bio: None, ..card })
            }),
            message: message.to_owned(),
        };
        encode(intent, &intent_sig, true, &text, proof, header, sign)
    };
    let fits = |bio: &str, message: &str| {
        with(bio, message).is_ok_and(|bytes| bytes.len() <= MAX_PLAINTEXT_BYTES)
    };
    if !fits("", "") {
        return Ok(Chosen::Wait);
    }
    let (bio, message) = if fits("", &full.message) {
        (
            prefix(&bio, |cut| fits(cut, &full.message)),
            full.message.as_str(),
        )
    } else {
        ("", prefix(&full.message, |cut| fits("", cut)))
    };
    Ok(Chosen::Shortened {
        plaintext: with(bio, message)?,
        bio_chars: bio.chars().count(),
        message_chars: message.chars().count(),
    })
}

/// the longest unicode scalar prefix that fits; the encoded size grows with the prefix.
fn prefix(text: &str, fits: impl Fn(&str) -> bool) -> &str {
    let ends: Vec<_> = text
        .char_indices()
        .map(|(at, _)| at)
        .skip(1)
        .chain([text.len()])
        .collect();
    let count = ends.partition_point(|&end| fits(&text[..end]));
    if count == 0 {
        ""
    } else {
        &text[..ends[count - 1]]
    }
}

/// strict decode of one opened plaintext against the exact seal header and scope. duplicate
/// keys, unknown fields and unsupported versions are refused before any signature is checked;
/// signatures are checked over the canonical validated intent and view.
pub(crate) fn decode(plaintext: &[u8], header: &[u8], scope: &Scope) -> Result<Opened, Refusal> {
    if plaintext.len() > MAX_PLAINTEXT_BYTES || header.len() != HEADER_BYTES {
        return Err(Refusal::Size);
    }
    unique_keys(plaintext)?;
    let delivery: Delivery = serde_json::from_slice(plaintext).map_err(|_| Refusal::Schema)?;
    let intent = delivery.intent;
    let text = Text {
        card: delivery.card,
        message: delivery.message,
    };
    if delivery.v != VERSION || !intent.valid(scope) || !text.valid() {
        return Err(Refusal::Schema);
    }
    let deadline = u64::from_be_bytes(
        header[CREATED_OFFSET + 8..HEADER_BYTES]
            .try_into()
            .expect("fixed header width"),
    );
    if deadline != intent.deadline_ms {
        return Err(Refusal::Binding);
    }
    if !verify_signature(
        &intent.device,
        &intent.signing_bytes()?,
        &delivery.intent_sig,
    ) || !verify_signature(
        &intent.device,
        &view_bytes(header, &delivery.intent_sig, delivery.shortened, &text)?,
        &delivery.view_sig,
    ) {
        return Err(Refusal::Signature);
    }
    if !delivery.shortened && text.commitment() != intent.commitment {
        return Err(Refusal::Commitment);
    }
    if delivery.proof.is_empty() || delivery.proof.len() > MAX_PROOF_OPS {
        return Err(Refusal::Proof);
    }
    let set = derive_device_set(&intent.applicant, &delivery.proof).map_err(|_| Refusal::Proof)?;
    let active = set
        .devices
        .iter()
        .any(|entry| entry.key == intent.device && entry.status == DeviceStatus::Active);
    if set.retired || !set.rejected.is_empty() || !active {
        return Err(Refusal::Proof);
    }
    Ok(Opened {
        intent,
        shortened: delivery.shortened,
        text,
        proof: delivery.proof,
    })
}

/// refuses any JSON object that repeats a key, at any depth.
fn unique_keys(bytes: &[u8]) -> Result<(), Refusal> {
    struct Unique;

    impl<'de> DeserializeSeed<'de> for Unique {
        type Value = ();

        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_any(self)
        }
    }

    impl<'de> Visitor<'de> for Unique {
        type Value = ();

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("json")
        }

        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }
        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            Ok(())
        }
        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            Ok(())
        }
        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            Ok(())
        }
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element_seed(Unique)?.is_some() {}
            Ok(())
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut seen = HashSet::new();
            while let Some(key) = map.next_key::<String>()? {
                if !seen.insert(key) {
                    return Err(de::Error::custom("duplicate key"));
                }
                map.next_value_seed(Unique)?;
            }
            Ok(())
        }
    }

    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    Unique
        .deserialize(&mut deserializer)
        .and_then(|()| deserializer.end())
        .map_err(|_| Refusal::Schema)
}
