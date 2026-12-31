//! the signed request inside the seal: the full text when it fits, else a marked shortened view
//! measured against the final encoding; strict decoding and shared vectors.

use super::*;
use crate::{
    devices::{create_add_key, create_genesis, create_remove_key, DeviceOp},
    social::{ContactProfile, UnixMillis, MAX_UNIX_MILLIS},
};
use crate::relay::admission::request::{
    choose, decode, Chosen, Intent, Op, Opened, Text, MAX_PLAINTEXT_BYTES,
};
use serde_json::Value;

fn history(device: &Ed25519Signer, rotations: u8) -> Vec<DeviceOp> {
    let mut ops = vec![create_genesis(device).unwrap()];
    for n in 0..rotations {
        let sibling = Ed25519Signer::from_seed(&[42 + n; 32]);
        ops.push(
            create_add_key(
                device.key(),
                device,
                crate::devices::NewDevice::Signer(&sibling),
                vec![ops.last().unwrap().id.clone()],
                UnixMillis::new(i64::from(n) * 2 + 1).unwrap(),
            )
            .unwrap(),
        );
        ops.push(
            create_remove_key(
                device.key(),
                device,
                sibling.key(),
                vec![ops.last().unwrap().id.clone()],
                UnixMillis::new(i64::from(n) * 2 + 2).unwrap(),
            )
            .unwrap(),
        );
    }
    ops
}

/// an identity whose second device signs; the proof adds that device.
fn separate_device(applicant: &Ed25519Signer, device: &Ed25519Signer) -> Vec<DeviceOp> {
    let genesis = create_genesis(applicant).unwrap();
    let add = create_add_key(
        applicant.key(),
        applicant,
        crate::devices::NewDevice::Signer(device),
        vec![genesis.id.clone()],
        UnixMillis::new(1).unwrap(),
    )
    .unwrap();
    vec![genesis, add]
}

fn texts() -> Vec<String> {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../../../../fixtures/profile/text-limits.json"))
            .unwrap();
    vectors
        .iter()
        .map(|vector| {
            vector["unit"]
                .as_str()
                .unwrap()
                .repeat(vector["repeat"].as_u64().unwrap() as usize)
                + vector["suffix"].as_str().unwrap()
        })
        .collect()
}

fn card(bio: &str) -> ContactProfile {
    ContactProfile {
        name: "𝄞".repeat(64),
        bio: Some(bio.into()),
        avatar: Some(format!("blake3:{}", "ab".repeat(32))),
        accent: Some(-MAX_UNIX_MILLIS),
    }
    .for_request()
    .unwrap()
}

fn intent(scope: &Scope, applicant: &PeerKey, device: &PeerKey, op: Op, text: &Text) -> Intent {
    Intent {
        v: 1,
        id: "outbox-7f3a".into(),
        authority: scope.endpoint.clone(),
        app: scope.app.clone(),
        op,
        role: (op == Op::Knock).then_some(crate::acl::Role::Member),
        code: (op == Op::Redeem).then(|| "a".repeat(128)),
        applicant: applicant.clone(),
        device: device.clone(),
        deadline_ms: DEADLINE,
        commitment: text.commitment(),
    }
}

struct World {
    crypto: RustCrypto,
    keypair: HpkeKeyPair,
    recipient: Recipient,
    delegation: Delegation,
    authority: Ed25519Signer,
}

impl World {
    fn new() -> Self {
        let crypto = RustCrypto::default();
        let (authority, keypair, recipient, delegation) = fixture(&crypto);
        Self {
            crypto,
            keypair,
            recipient,
            delegation,
            authority,
        }
    }

    /// seals `plaintext` through the real binding, opens it and decodes it.
    fn round_trip(&self, plaintext: &[u8]) -> (usize, Result<Opened, Refusal>) {
        let selection = selected(&self.recipient, &self.delegation);
        let binding = verify(&self.authority, &selection, &self.recipient, &self.delegation)
            .unwrap();
        let sealed = binding
            .seal(&self.crypto, plaintext, NOW, DEADLINE, NOW)
            .unwrap();
        let opened = binding.open(&self.crypto, &self.keypair, &sealed, NOW).unwrap();
        (
            sealed.len(),
            decode(&opened, &sealed[..HEADER_BYTES], &self.recipient.scope),
        )
    }

    fn header(&self) -> [u8; HEADER_BYTES] {
        let selection = selected(&self.recipient, &self.delegation);
        verify(&self.authority, &selection, &self.recipient, &self.delegation)
            .unwrap()
            .header(NOW, DEADLINE, NOW)
            .unwrap()
    }
}

#[test]
fn fitting_requests_keep_all_text_and_overflow_cuts_bio_then_message_then_waits() {
    let world = World::new();
    let header = world.header();
    let texts = texts();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let phone = Ed25519Signer::from_seed(&[60; 32]);
    let scope = &world.recipient.scope;

    for (label, signer, proof, op, bio, message, expected) in [
        ("redeem with maximal card", &applicant, history(&applicant, 0), Op::Redeem, 1, None, "full"),
        ("phone signs a redeem", &phone, separate_device(&applicant, &phone), Op::Redeem, 1, None, "full"),
        ("escaped multiline knock", &applicant, history(&applicant, 1), Op::Knock, 0, Some(3), "full"),
        ("max-escaped knock", &applicant, history(&applicant, 1), Op::Knock, 1, Some(4), "bio"),
        ("knock with longer history", &applicant, history(&applicant, 10), Op::Knock, 1, Some(4), "message"),
        ("knock with oversized mandatory history", &applicant, history(&applicant, 15), Op::Knock, 1, Some(4), "wait"),
    ] {
        let full = Text {
            card: Some(card(&texts[bio])),
            message: message.map(|at| texts[at].clone()).unwrap_or_default(),
        };
        let intent = intent(scope, applicant.key(), signer.key(), op, &full);
        let sign = |bytes: &[u8]| signer.sign(bytes);
        let chosen = choose(&intent, &full, &proof, &header, &sign).unwrap();
        let (outcome, plaintext) = match chosen {
            Chosen::Full(plaintext) => ("full", plaintext),
            Chosen::Shortened {
                plaintext,
                bio_chars,
                message_chars,
            } => {
                let outcome = if message_chars == full.message.chars().count() {
                    assert!(bio_chars < texts[bio].trim().chars().count());
                    "bio"
                } else {
                    assert_eq!(bio_chars, 0);
                    "message"
                };
                (outcome, plaintext)
            }
            Chosen::Wait => ("wait", Vec::new()),
        };
        assert_eq!(outcome, expected, "{label}");
        if outcome == "wait" {
            continue;
        }
        assert!(plaintext.len() <= MAX_PLAINTEXT_BYTES, "{label}");
        let (sealed, opened) = world.round_trip(&plaintext);
        let opened = opened.unwrap();
        // the logical intent, its commitment and the proof are untouched by shortening.
        assert_eq!(opened.intent, intent, "{label}");
        assert_eq!(opened.proof, proof, "{label}");
        assert_eq!(opened.shortened, outcome != "full", "{label}");
        if opened.shortened {
            assert_ne!(opened.text.commitment(), intent.commitment);
            // one more scalar, at most twelve escaped bytes, would not have fit.
            assert!(sealed > MAX_SEALED_BYTES - 12, "{label}: {sealed}");
        } else {
            assert_eq!(opened.text, full);
        }
        println!("{label}: sealed={sealed} proof_ops={}", proof.len());
    }
}

#[test]
fn the_compact_card_edge_holds_on_the_final_encoding() {
    let world = World::new();
    let header = world.header();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let raw = |bytes: usize| {
        // trailing spaces count toward the raw compact size and trim away when normalized.
        let mut value = serde_json::to_value(card("x")).unwrap();
        let pad = bytes - serde_json::to_vec(&value).unwrap().len();
        value["bio"] = format!("x{}", " ".repeat(pad)).into();
        assert_eq!(serde_json::to_vec(&value).unwrap().len(), bytes);
        value
    };
    assert!(ContactProfile::from_request(&raw(8_401)).is_none());
    let edge = ContactProfile::from_request(&raw(8_400)).unwrap();
    assert_eq!(edge.bio.as_deref(), Some("x"));

    let full = Text {
        card: Some(edge),
        message: String::new(),
    };
    let intent = intent(
        &world.recipient.scope,
        applicant.key(),
        applicant.key(),
        Op::Redeem,
        &full,
    );
    let sign = |bytes: &[u8]| applicant.sign(bytes);
    let Chosen::Full(plaintext) =
        choose(&intent, &full, &history(&applicant, 0), &header, &sign).unwrap()
    else {
        panic!("a small card fits");
    };
    assert_eq!(world.round_trip(&plaintext).1.unwrap().text, full);

    // a raw untrimmed card is not a request card on the final encoding.
    let mut tampered: Value = serde_json::from_slice(&plaintext).unwrap();
    tampered["card"] = raw(8_400);
    assert_eq!(
        decode(
            &serde_json::to_vec(&tampered).unwrap(),
            &header,
            &world.recipient.scope
        ),
        Err(Refusal::Schema)
    );
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Vector {
    name: String,
    plaintext: String,
    refusal: Option<String>,
}

fn vectors() -> (World, [u8; HEADER_BYTES], Vec<Vector>) {
    let world = World::new();
    let header = world.header();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let other = Ed25519Signer::from_seed(&[43; 32]);
    let scope = world.recipient.scope.clone();
    let full = Text {
        card: Some(card("plays the bassoon.")),
        message: "hi, it is nancy.".into(),
    };
    let proof = history(&applicant, 0);
    let intent = intent(&scope, applicant.key(), applicant.key(), Op::Knock, &full);
    let sign = |bytes: &[u8]| applicant.sign(bytes);
    let Chosen::Full(valid) = choose(&intent, &full, &proof, &header, &sign).unwrap() else {
        unreachable!()
    };
    let text = String::from_utf8(valid.clone()).unwrap();
    let value: Value = serde_json::from_slice(&valid).unwrap();
    let edit = |change: &dyn Fn(&mut Value)| {
        let mut value = value.clone();
        change(&mut value);
        serde_json::to_string(&value).unwrap()
    };
    let resign = |intent: &Intent, shortened: bool, text: &Text, by: &Ed25519Signer| {
        let intent_sig = by.sign(&intent.signing_bytes().unwrap());
        let view = request_view(&header, &intent_sig, shortened, text);
        let mut value = value.clone();
        value["intent"] = serde_json::to_value(intent).unwrap();
        value["intentSig"] = serde_json::to_value(&intent_sig).unwrap();
        value["shortened"] = shortened.into();
        value["card"] = serde_json::to_value(&text.card).unwrap();
        value["message"] = text.message.clone().into();
        value["viewSig"] = serde_json::to_value(by.sign(&view)).unwrap();
        serde_json::to_string(&value).unwrap()
    };
    let other_text = Text {
        message: "hi, it is someone else.".into(),
        ..full.clone()
    };
    let mut vectors = vec![
        ("valid", text.clone(), None),
        (
            "duplicate key",
            text.replacen("{\"v\":1,", "{\"v\":1,\"v\":1,", 1),
            Some("Schema"),
        ),
        (
            "duplicate nested key",
            text.replacen("\"intent\":{", "\"intent\":{\"app\":\"x\",", 1),
            Some("Schema"),
        ),
        ("unknown field", edit(&|v| v["extra"] = 1.into()), Some("Schema")),
        (
            "unknown intent field",
            edit(&|v| v["intent"]["extra"] = 1.into()),
            Some("Schema"),
        ),
        ("unsupported version", edit(&|v| v["v"] = 2.into()), Some("Schema")),
        (
            "unsupported intent version",
            resign(&Intent { v: 2, ..intent.clone() }, false, &full, &applicant),
            Some("Schema"),
        ),
        (
            "knock with a code",
            resign(
                &Intent {
                    code: Some("c".into()),
                    ..intent.clone()
                },
                false,
                &full,
                &applicant,
            ),
            Some("Schema"),
        ),
        (
            "another app",
            resign(
                &Intent {
                    app: "elsewhere".into(),
                    ..intent.clone()
                },
                false,
                &full,
                &applicant,
            ),
            Some("Schema"),
        ),
        (
            "another deadline",
            resign(
                &Intent {
                    deadline_ms: DEADLINE + 1,
                    ..intent.clone()
                },
                false,
                &full,
                &applicant,
            ),
            Some("Binding"),
        ),
        (
            "shortened flag flipped",
            edit(&|v| v["shortened"] = true.into()),
            Some("Signature"),
        ),
        (
            "message replaced",
            edit(&|v| v["message"] = "give me admin".into()),
            Some("Signature"),
        ),
        (
            "signed by a device outside the proof",
            resign(
                &Intent {
                    device: other.key().clone(),
                    ..intent.clone()
                },
                false,
                &full,
                &other,
            ),
            Some("Proof"),
        ),
        (
            "unshortened text off the commitment",
            resign(&intent, false, &other_text, &applicant),
            Some("Commitment"),
        ),
        (
            "shortened text is accepted and marked",
            resign(&intent, true, &other_text, &applicant),
            None,
        ),
        ("empty proof", edit(&|v| v["proof"] = Value::Array(Vec::new())), Some("Proof")),
    ];
    vectors.sort_by(|a, b| a.0.cmp(b.0));
    let vectors = vectors
        .into_iter()
        .map(|(name, plaintext, refusal)| Vector {
            name: name.into(),
            plaintext,
            refusal: refusal.map(Into::into),
        })
        .collect();
    (world, header, vectors)
}

fn request_view(header: &[u8], intent_sig: &Signature, shortened: bool, text: &Text) -> Vec<u8> {
    canonical_json(&json!({
        "domain": "haruspex/admission-view/v1",
        "sealHeader": crate::identity::signing::base64url_encode(header),
        "intentSig": intent_sig,
        "shortened": shortened,
        "card": text.card,
        "message": text.message,
    }))
    .unwrap()
    .into_bytes()
}

#[test]
fn shared_request_vectors_decode_strictly() {
    let (world, header, vectors) = vectors();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/relay/v2/admission-request.json"
    );
    let fixture = json!({
        "about": "admission request plaintexts; seeds: authority [1;32], hpke [2;32], relay hub [3;32], applicant [41;32], outsider [43;32].",
        "scope": world.recipient.scope,
        "headerHex": hex::encode(header),
        "vectors": vectors,
    });
    if std::env::var("ADMISSION_WRITE_FIXTURES").is_ok() {
        std::fs::write(path, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
    }
    let pinned: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(pinned, fixture, "regenerate with ADMISSION_WRITE_FIXTURES=1");
    let header = hex::decode(pinned["headerHex"].as_str().unwrap()).unwrap();
    for vector in pinned["vectors"].as_array().unwrap() {
        let result = decode(
            vector["plaintext"].as_str().unwrap().as_bytes(),
            &header,
            &world.recipient.scope,
        );
        assert_eq!(
            result.err().map(|refusal| format!("{refusal:?}")),
            vector["refusal"].as_str().map(str::to_owned),
            "{}",
            vector["name"]
        );
    }
}
