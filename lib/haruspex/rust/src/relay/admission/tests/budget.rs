//! sizing candidate only: v1 bodies with their existing signed device operations, inside
//! an applicant-signed test wrapper. neither the wrapper nor the prefix probe is a wire API.

use super::*;
use crate::{
    acl::Role,
    devices::{
        admit_device_ops, create_add_key, create_genesis, create_remove_key, derive_device_set,
        DeviceOp, NewDevice,
    },
    identity::signing::base64url_encode,
    protocol::{CoreMessage, FriendzMessage, InviteOp, WireKnockScope},
    record::Ext,
    social::{ContactProfile, UnixMillis, MAX_UNIX_MILLIS, REQUEST_PROFILE_KEY},
};
use serde_json::Value;

#[derive(Serialize)]
struct Intent<'a> {
    v: u8,
    applicant: &'a PeerKey,
    device: &'a PeerKey,
    shortened: bool,
    body: &'a FriendzMessage,
}

impl Intent<'_> {
    fn signing_bytes(&self, header: &[u8]) -> Vec<u8> {
        canonical_json(&json!({
            "domain": "haruspex/admission-request/v1",
            "sealHeader": base64url_encode(header),
            "intent": self,
        }))
        .unwrap()
        .into_bytes()
    }

    fn encode(&self, signature: &Signature) -> Vec<u8> {
        #[derive(Serialize)]
        struct Signed<'a> {
            intent: &'a Intent<'a>,
            signature: &'a Signature,
        }
        serde_json::to_vec(&Signed {
            intent: self,
            signature,
        })
        .unwrap()
    }
}

struct Request<'a> {
    applicant: &'a Ed25519Signer,
    app: &'a str,
    proof: Vec<DeviceOp>,
    card: ContactProfile,
    intro: Option<String>,
}

impl Request<'_> {
    fn body(&self, bio: &str, intro: &str) -> FriendzMessage {
        let card = ContactProfile {
            bio: Some(bio.into()),
            ..self.card.clone()
        }
        .for_request()
        .unwrap();
        let mut ext = Ext::new();
        ext.set_typed(REQUEST_PROFILE_KEY, &card).unwrap();
        FriendzMessage::Core(if self.intro.is_some() {
            CoreMessage::KnockRequest {
                v: 1,
                knock_id: "k".repeat(36),
                node_id: self.applicant.key().canonical_text().unwrap(),
                username: None,
                message: intro.into(),
                scope: WireKnockScope::Resource {
                    resource_id: self.app.into(),
                    requested_role: Some(Role::Member),
                },
                app: Some(self.app.into()),
                authority: Some(self.proof.clone()),
                ext: Some(ext),
            }
        } else {
            CoreMessage::InviteRequest {
                v: 1,
                request_id: "r".into(),
                op: InviteOp::Redeem,
                resource_id: self.app.into(),
                code: "a".repeat(128),
                authority: Some(self.proof.clone()),
                ext: Some(ext),
            }
        })
    }

    fn intent<'a>(&'a self, body: &'a FriendzMessage, shortened: bool) -> Intent<'a> {
        Intent {
            v: 1,
            applicant: self.applicant.key(),
            device: self.applicant.key(),
            shortened,
            body,
        }
    }
}

fn history(applicant: &Ed25519Signer, rotations: u8) -> Vec<DeviceOp> {
    let mut ops = vec![create_genesis(applicant).unwrap()];
    for n in 0..rotations {
        let sibling = Ed25519Signer::from_seed(&[42 + n; 32]);
        ops.push(
            create_add_key(
                applicant.key(),
                applicant,
                NewDevice::Signer(&sibling),
                vec![ops.last().unwrap().id.clone()],
                UnixMillis::new(i64::from(n) * 2 + 1).unwrap(),
                None,
            )
            .unwrap(),
        );
        ops.push(
            create_remove_key(
                applicant.key(),
                applicant,
                sibling.key(),
                vec![ops.last().unwrap().id.clone()],
                UnixMillis::new(i64::from(n) * 2 + 2).unwrap(),
            )
            .unwrap(),
        );
    }
    assert!(ops.len() <= crate::protocol::codec::MAX_FRIEND_AUTHORITY);
    assert!(derive_device_set(applicant.key(), &ops)
        .unwrap()
        .rejected
        .is_empty());
    assert_eq!(
        admit_device_ops(applicant.key(), &[], &ops, &Default::default())
            .unwrap()
            .accepted
            .len(),
        ops.len()
    );
    ops
}

// test-only serialized prefix probe. the fixture's JSON size is monotone over scalar prefixes.
fn prefix(text: &str, fits: impl Fn(&str) -> bool) -> &str {
    let ends: Vec<_> = text
        .char_indices()
        .map(|(i, _)| i)
        .chain([text.len()])
        .collect();
    &text[..ends[ends.partition_point(|&i| fits(&text[..i])) - 1]]
}

fn proof_bytes<'a>(encoded: &'a [u8], expected: &[DeviceOp]) -> &'a [u8] {
    let key = b"\"authority\":";
    let start = encoded
        .windows(key.len())
        .position(|part| part == key)
        .unwrap()
        + key.len();
    let raw = &encoded[start..];
    let mut parser = serde_json::Deserializer::from_slice(raw).into_iter::<Vec<DeviceOp>>();
    assert_eq!(parser.next().unwrap().unwrap(), expected);
    &raw[..parser.byte_offset()]
}

#[test]
fn v1_admission_hpke_budget_and_ordered_text_probe() {
    let crypto = RustCrypto::default();
    let (authority, keypair, recipient, delegation) = fixture(&crypto);
    let selection = selected(&recipient, &delegation);
    let binding = verify(&authority, &selection, &recipient, &delegation).unwrap();
    let header = binding.header(NOW, DEADLINE, NOW).unwrap();
    let applicant = Ed25519Signer::from_seed(&[41; 32]);
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../fixtures/profile/text-limits.json"
    ))
    .unwrap();
    let text = |i: usize| {
        vectors[i]["unit"]
            .as_str()
            .unwrap()
            .repeat(vectors[i]["repeat"].as_u64().unwrap() as usize)
            + vectors[i]["suffix"].as_str().unwrap()
    };
    let overhead = HEADER_BYTES + KEM_BYTES + TAG_BYTES;
    let mut request = Request {
        applicant: &applicant,
        app: &recipient.scope.app,
        proof: history(&applicant, 0),
        card: ContactProfile {
            name: "𝄞".repeat(64),
            bio: Some(text(1)),
            avatar: Some(format!("blake3:{}", "ab".repeat(32))),
            accent: Some(-MAX_UNIX_MILLIS),
        },
        intro: None,
    };
    assert_eq!(serde_json::to_vec(&request.card).unwrap().len(), 8_386);

    for (label, rotations, bio_vector, intro_vector, expected) in [
        ("redeem with maximal card", 0, 1, None, "full"),
        ("escaped multiline knock", 1, 0, Some(3), "full"),
        ("max-escaped knock", 1, 1, Some(4), "bio"),
        ("knock with longer history", 10, 1, Some(4), "intro"),
        (
            "knock with oversized mandatory history",
            15,
            1,
            Some(4),
            "wait",
        ),
    ] {
        request.proof = history(&applicant, rotations);
        request.card.bio = Some(text(bio_vector));
        request.intro = intro_vector.map(text);
        let bio = request.card.bio.as_deref().unwrap();
        let intro = request.intro.as_deref().unwrap_or_default();
        let full_body = request.body(bio, intro);
        let full_direct = serde_json::to_vec(&full_body).unwrap();
        let proof = proof_bytes(&full_direct, &request.proof);
        let full = request.intent(&full_body, false);
        let full_sig = applicant.sign(&full.signing_bytes(&header));
        let full_signed = full.encode(&full_sig);

        // real signed HPKE measurement, including oversized objects made only for this oracle.
        let measure = |payload: &[u8]| {
            let sealed = binding.encode(&crypto, payload, &header).unwrap();
            assert_eq!(sealed.len(), payload.len() + overhead);
            sealed
        };
        let full_sealed = measure(&full_signed);
        let full_size = full_sealed.len();
        let refuse_oversized = |signed: &[u8], sealed: &[u8]| {
            assert_eq!(
                binding.seal(&crypto, signed, NOW, DEADLINE, NOW),
                Err(Refusal::Size)
            );
            assert_eq!(binding.check_held(sealed, NOW), Err(Refusal::Size));
            assert_eq!(
                binding.open(&crypto, &keypair, sealed, NOW),
                Err(Refusal::Size)
            );
        };
        if full_size > MAX_SEALED_BYTES {
            refuse_oversized(&full_signed, &full_sealed);
        }
        let sized = |bio: &str, intro: &str| {
            // Ed25519's own base64url signature has constant compact JSON width.
            request
                .intent(&request.body(bio, intro), true)
                .encode(&full_sig)
                .len()
                + overhead
        };
        let mandatory = sized("", "");
        let (outcome, chosen_bio, chosen_intro) = if full_size <= MAX_SEALED_BYTES {
            ("full", bio, intro)
        } else if mandatory > MAX_SEALED_BYTES {
            let body = request.body("", "");
            let intent = request.intent(&body, true);
            let signed = intent.encode(&applicant.sign(&intent.signing_bytes(&header)));
            let oversized = measure(&signed);
            assert_eq!(oversized.len(), mandatory);
            assert_eq!(proof_bytes(&signed, &request.proof), proof);
            refuse_oversized(&signed, &oversized);
            println!(
                "{label}: direct={} proof={} full={full_size} mandatory={mandatory} outcome=wait",
                full_direct.len(),
                proof.len()
            );
            assert_eq!(expected, "wait");
            continue;
        } else if sized("", intro) <= MAX_SEALED_BYTES {
            (
                "bio",
                prefix(bio, |p| sized(p, intro) <= MAX_SEALED_BYTES),
                intro,
            )
        } else {
            (
                "intro",
                "",
                prefix(intro, |p| sized("", p) <= MAX_SEALED_BYTES),
            )
        };
        assert_eq!(outcome, expected);
        let shortened = outcome != "full";
        let adjusted = request.body(chosen_bio, chosen_intro);
        let candidate = request.intent(&adjusted, shortened);
        let signed = candidate.encode(&applicant.sign(&candidate.signing_bytes(&header)));
        assert_eq!(
            signed.len() + overhead,
            if shortened {
                sized(chosen_bio, chosen_intro)
            } else {
                full_size
            }
        );
        let sealed = binding.seal(&crypto, &signed, NOW, DEADLINE, NOW).unwrap();
        assert!(binding.check_held(&sealed, NOW).is_ok());
        let opened = binding.open(&crypto, &keypair, &sealed, NOW).unwrap();
        assert_eq!(opened, signed);
        assert_eq!(proof_bytes(&opened, &request.proof), proof);
        let decoded: Value = serde_json::from_slice(&opened).unwrap();
        assert_eq!(decoded["intent"]["shortened"], shortened);
        assert_eq!(
            serde_json::from_value::<FriendzMessage>(decoded["intent"]["body"].clone()).unwrap(),
            adjusted
        );
        let signature = serde_json::from_value(decoded["signature"].clone()).unwrap();
        assert!(verify_signature(
            applicant.key(),
            &candidate.signing_bytes(&header),
            &signature
        ));
        if shortened {
            assert!(!verify_signature(
                applicant.key(),
                &full.signing_bytes(&header),
                &signature
            ));
        }
        assert_eq!(
            serde_json::to_vec(&request.body(bio, intro)).unwrap(),
            full_direct
        );
        println!("{label}: direct={} proof={} full={full_size} mandatory={mandatory} chosen={} bio={} intro={}", full_direct.len(), proof.len(), sealed.len(), chosen_bio.chars().count(), chosen_intro.chars().count());
    }
}
