//! the signed request inside the seal: the full text when it fits, else a marked shortened view
//! measured against the final encoding; strict decoding and shared vectors.

use super::*;
use crate::relay::admission::offer::Offer;
use crate::relay::admission::request::{
    choose, decode, Carried, Chosen, Direct, Intent, Op, Opened, Text, MAX_PLAINTEXT_BYTES,
};
use crate::{
    devices::{create_add_key, create_genesis, create_remove_key, DeviceOp},
    social::{ContactProfile, UnixMillis, MAX_UNIX_MILLIS},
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
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../fixtures/profile/text-limits.json"
    ))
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
    fn offer(&self) -> String {
        Offer::issue(self.recipient.clone(), self.delegation.clone(), |bytes| {
            Some(self.authority.sign(bytes))
        })
        .unwrap()
    }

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
        let binding = verify(
            &self.authority,
            &selection,
            &self.recipient,
            &self.delegation,
        )
        .unwrap();
        let sealed = binding
            .seal(&self.crypto, plaintext, NOW, DEADLINE, NOW)
            .unwrap();
        let opened = binding
            .open(&self.crypto, &self.keypair, &sealed, NOW)
            .unwrap();
        (
            sealed.len(),
            decode(&opened, &sealed[..HEADER_BYTES], &self.recipient.scope),
        )
    }

    fn header(&self) -> [u8; HEADER_BYTES] {
        let selection = selected(&self.recipient, &self.delegation);
        verify(
            &self.authority,
            &selection,
            &self.recipient,
            &self.delegation,
        )
        .unwrap()
        .header(NOW, DEADLINE, NOW)
        .unwrap()
    }
}

struct Choice {
    label: &'static str,
    intent: Intent,
    full: Text,
    proof: Vec<DeviceOp>,
    chosen: Chosen,
}

impl Choice {
    /// `full`, `bio` (the bio was cut), `message` (no bio, the message was cut) or `wait`.
    fn outcome(&self) -> &'static str {
        match &self.chosen {
            Chosen::Full(_) => "full",
            Chosen::Shortened { message_chars, .. }
                if *message_chars == self.full.message.chars().count() =>
            {
                "bio"
            }
            Chosen::Shortened { .. } => "message",
            Chosen::Wait => "wait",
        }
    }

    fn summary(&self) -> Value {
        let (bio, message, bytes) = match &self.chosen {
            Chosen::Full(plaintext) => (
                self.full
                    .card
                    .as_ref()
                    .and_then(|c| c.bio.as_ref())
                    .map_or(0, |b| b.chars().count()),
                self.full.message.chars().count(),
                plaintext.len(),
            ),
            Chosen::Shortened {
                plaintext,
                bio_chars,
                message_chars,
            } => (*bio_chars, *message_chars, plaintext.len()),
            Chosen::Wait => (0, 0, 0),
        };
        json!({
            "name": self.label,
            "op": self.intent.op,
            "proofOps": self.proof.len(),
            "outcome": self.outcome(),
            "bioChars": bio,
            "messageChars": message,
            "plaintextBytes": bytes,
        })
    }
}

/// the sizing cases: the bio and message come from `fixtures/profile/text-limits.json`.
fn choices(world: &World) -> Vec<Choice> {
    let header = world.header();
    let texts = texts();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let phone = Ed25519Signer::from_seed(&[60; 32]);
    let scope = &world.recipient.scope;
    [
        (
            "redeem with maximal card",
            &applicant,
            history(&applicant, 0),
            Op::Redeem,
            1,
            None,
        ),
        (
            "phone signs a redeem",
            &phone,
            separate_device(&applicant, &phone),
            Op::Redeem,
            1,
            None,
        ),
        (
            "escaped multiline knock",
            &applicant,
            history(&applicant, 1),
            Op::Knock,
            0,
            Some(3),
        ),
        (
            "max-escaped knock",
            &applicant,
            history(&applicant, 1),
            Op::Knock,
            1,
            Some(4),
        ),
        (
            "knock with longer history",
            &applicant,
            history(&applicant, 10),
            Op::Knock,
            1,
            Some(4),
        ),
        (
            "knock with oversized mandatory history",
            &applicant,
            history(&applicant, 15),
            Op::Knock,
            1,
            Some(4),
        ),
    ]
    .into_iter()
    .map(|(label, signer, proof, op, bio, message)| {
        let full = Text {
            card: Some(card(&texts[bio])),
            message: message.map(|at| texts[at].clone()).unwrap_or_default(),
        };
        let intent = intent(scope, applicant.key(), signer.key(), op, &full);
        let chosen = choose(&intent, &full, &proof, &header, &|bytes| signer.sign(bytes)).unwrap();
        Choice {
            label,
            intent,
            full,
            proof,
            chosen,
        }
    })
    .collect()
}

#[test]
fn fitting_requests_keep_all_text_and_overflow_cuts_bio_then_message_then_waits() {
    let world = World::new();
    let outcomes = ["full", "full", "full", "bio", "message", "wait"];
    for (choice, expected) in choices(&world).into_iter().zip(outcomes) {
        let label = choice.label;
        assert_eq!(choice.outcome(), expected, "{label}");
        let plaintext = match choice.chosen {
            Chosen::Wait => continue,
            Chosen::Full(plaintext) => plaintext,
            Chosen::Shortened {
                plaintext,
                bio_chars,
                ..
            } => {
                let bio = choice.full.card.as_ref().and_then(|card| card.bio.as_ref());
                assert!(bio_chars < bio.unwrap().chars().count(), "{label}");
                assert!(expected == "bio" || bio_chars == 0, "{label}");
                plaintext
            }
        };
        assert!(plaintext.len() <= MAX_PLAINTEXT_BYTES, "{label}");
        let (sealed, opened) = world.round_trip(&plaintext);
        let opened = opened.unwrap();
        // the logical intent, its commitment and the proof are untouched by shortening.
        assert_eq!(opened.intent, choice.intent, "{label}");
        assert_eq!(opened.proof, choice.proof, "{label}");
        assert_eq!(opened.shortened, expected != "full", "{label}");
        if opened.shortened {
            assert_ne!(opened.text.commitment(), choice.intent.commitment);
            // one more scalar, at most twelve escaped bytes, would not have fit.
            assert!(sealed > MAX_SEALED_BYTES - 12, "{label}: {sealed}");
        } else {
            assert_eq!(opened.text, choice.full);
        }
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

#[test]
fn a_reseal_after_rotation_keeps_the_logical_request() {
    let world = World::new();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let full = Text {
        card: Some(card("plays the bassoon.")),
        message: "hi, it is nancy.".into(),
    };
    let intent = intent(
        &world.recipient.scope,
        applicant.key(),
        applicant.key(),
        Op::Knock,
        &full,
    );
    let sign = |bytes: &[u8]| applicant.sign(bytes);
    let proof = history(&applicant, 0);
    let Chosen::Full(before) = choose(&intent, &full, &proof, &world.header(), &sign).unwrap()
    else {
        panic!("a short request fits");
    };

    let keypair = world.crypto.derive_hpke_keypair(HPKE, &[9; 32]).unwrap();
    let rotated = World {
        crypto: RustCrypto::default(),
        recipient: Recipient {
            public_key: keypair.public.as_slice().try_into().unwrap(),
            generation: world.recipient.generation + 1,
            ..world.recipient.clone()
        },
        keypair,
        delegation: world.delegation.clone(),
        authority: Ed25519Signer::from_seed(&[1; 32]),
    };
    let header = rotated.header();
    assert_ne!(header, world.header());
    // the copy sealed for the old key binds the old header and is not valid under the new one.
    assert_eq!(
        decode(&before, &header, &rotated.recipient.scope),
        Err(Refusal::Signature)
    );
    let Chosen::Full(after) = choose(&intent, &full, &proof, &header, &sign).unwrap() else {
        panic!("a short request fits");
    };
    let opened = rotated.round_trip(&after).1.unwrap();
    assert_eq!(opened.intent, intent);
    let signature =
        |plaintext: &[u8]| serde_json::from_slice::<Value>(plaintext).unwrap()["intentSig"].clone();
    assert_eq!(signature(&before), signature(&after));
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
        (
            "unknown field",
            edit(&|v| v["extra"] = 1.into()),
            Some("Schema"),
        ),
        (
            "unknown intent field",
            edit(&|v| v["intent"]["extra"] = 1.into()),
            Some("Schema"),
        ),
        (
            "unsupported version",
            edit(&|v| v["v"] = 2.into()),
            Some("Schema"),
        ),
        (
            "unsupported intent version",
            resign(
                &Intent {
                    v: 2,
                    ..intent.clone()
                },
                false,
                &full,
                &applicant,
            ),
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
        (
            "empty proof",
            edit(&|v| v["proof"] = Value::Array(Vec::new())),
            Some("Proof"),
        ),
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
        "about": "admission request plaintexts; seeds: authority [1;32], hpke [2;32], relay hub [3;32], applicant [41;32], phone [60;32], outsider [43;32]. choices use fixtures/profile/text-limits.json.",
        "maxSealedBytes": MAX_SEALED_BYTES,
        "maxPlaintextBytes": MAX_PLAINTEXT_BYTES,
        "scope": world.recipient.scope,
        "headerHex": hex::encode(header),
        "vectors": vectors,
        "choices": choices(&world).iter().map(Choice::summary).collect::<Vec<_>>(),
        "offer": { "token": world.offer(), "nowMs": NOW },
    });
    if std::env::var("ADMISSION_WRITE_FIXTURES").is_ok() {
        std::fs::write(path, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
    }
    let pinned: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        pinned, fixture,
        "regenerate with ADMISSION_WRITE_FIXTURES=1"
    );
    let offer = Offer::decode(
        pinned["offer"]["token"].as_str().unwrap(),
        &world.recipient.scope,
        NOW,
    )
    .unwrap();
    assert_eq!(offer.recipient.public_key, world.recipient.public_key);
    assert!(offer.delegation.relay == world.delegation.relay);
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

#[test]
fn a_direct_intent_must_match_the_request_it_rides_with() {
    let world = World::new();
    let scope = &world.recipient.scope;
    let applicant = Ed25519Signer::from_seed(&[51; 32]);
    let device = Ed25519Signer::from_seed(&[52; 32]);
    let full = Text {
        card: Some(card("plays the bassoon.")),
        message: "hi, it is nancy.".into(),
    };
    let signed = |intent: Intent| Carried {
        intent_sig: device.sign(&intent.signing_bytes().unwrap()),
        intent,
    };
    let carried = signed(intent(
        scope,
        applicant.key(),
        device.key(),
        Op::Knock,
        &full,
    ));
    fn direct<'a>(
        scope: &'a Scope,
        applicant: &'a PeerKey,
        role: Option<crate::acl::Role>,
        device: &'a PeerKey,
    ) -> Direct<'a> {
        Direct {
            scope,
            op: Op::Knock,
            role,
            code: None,
            applicant,
            device,
        }
    }
    let direct = |role, device| direct(scope, applicant.key(), role, device);
    let member = Some(crate::acl::Role::Member);
    assert_eq!(
        carried.verify(&direct(member, device.key()), &full, NOW),
        Ok(&carried.intent)
    );
    // another transport device, another role, or changed text is not this request.
    assert_eq!(
        carried.verify(&direct(member, applicant.key()), &full, NOW),
        Err(Refusal::Schema)
    );
    assert_eq!(
        carried.verify(&direct(None, device.key()), &full, NOW),
        Err(Refusal::Schema)
    );
    let changed = Text {
        message: "hi, it is sluggo.".into(),
        ..full.clone()
    };
    assert_eq!(
        carried.verify(&direct(member, device.key()), &changed, NOW),
        Err(Refusal::Commitment)
    );
    assert_eq!(
        carried.verify(&direct(member, device.key()), &full, DEADLINE),
        Err(Refusal::Time)
    );
    let forged = Carried {
        intent_sig: applicant.sign(&carried.intent.signing_bytes().unwrap()),
        ..carried.clone()
    };
    assert_eq!(
        forged.verify(&direct(member, device.key()), &full, NOW),
        Err(Refusal::Signature)
    );
    // the fingerprint ignores which of the applicant's devices signed.
    let sibling = intent(scope, applicant.key(), applicant.key(), Op::Knock, &full);
    assert_eq!(sibling.fingerprint(), carried.intent.fingerprint());
    assert_ne!(
        intent(scope, applicant.key(), device.key(), Op::Knock, &changed).fingerprint(),
        carried.intent.fingerprint()
    );
}

#[test]
fn an_offer_is_the_authoritys_for_this_app_and_still_live() {
    let world = World::new();
    let token = world.offer();
    let scope = &world.recipient.scope;
    assert_eq!(
        Offer::decode(&token, scope, NOW).unwrap().valid_until_ms(),
        world.delegation.valid_until_ms
    );
    let other_app = Scope {
        app: "other".into(),
        ..scope.clone()
    };
    let other_authority = Scope {
        endpoint: Ed25519Signer::from_seed(&[43; 32]).key().clone(),
        ..scope.clone()
    };
    for (scope, refusal) in [
        (&other_app, Refusal::Signature),
        (&other_authority, Refusal::Signature),
    ] {
        assert_eq!(Offer::decode(&token, scope, NOW).err(), Some(refusal));
    }
    assert_eq!(
        Offer::decode(&token, scope, world.delegation.valid_until_ms).err(),
        Some(Refusal::Time)
    );
    // a re-encoded token (not canonical) or an extra field is refused before any signature check.
    let json = crate::identity::signing::base64url_decode(&token).unwrap();
    let mut value: Value = serde_json::from_slice(&json).unwrap();
    let pretty = crate::identity::signing::base64url_encode(
        serde_json::to_string_pretty(&value).unwrap().as_bytes(),
    );
    value["extra"] = Value::Bool(true);
    let extra = crate::identity::signing::base64url_encode(
        crate::record::canonical_json(&value).unwrap().as_bytes(),
    );
    for token in [pretty, extra, "a".repeat(2_049), String::new()] {
        assert_eq!(
            Offer::decode(&token, scope, NOW).err(),
            Some(Refusal::Schema)
        );
    }
}
