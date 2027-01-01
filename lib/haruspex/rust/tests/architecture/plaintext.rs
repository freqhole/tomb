//! chat content never travels a plaintext path. remove the rule by deleting this file and
//! its `mod` line.

use std::fs;
use std::path::Path;

use syn::Item;

use super::scan::{code_only, is_test_file, parse, relative, rust_files};

/// the plaintext-chat-path findings for one file: `rel` is relative to `src/`.
fn plaintext_chat_findings(rel: &str, source: &str) -> Vec<String> {
    let code = code_only(source);
    let mut found = Vec::new();
    let sealers = ["peer/core/chat/seal.rs", "peer/core/chat/records.rs"];
    // these tests supply fake sealed bytes to exercise facade delivery and persona responses.
    let outbox_fixture =
        rel == "peer/core/outbox/tests.rs" || rel == "testing/peer/persona_tests.rs";
    if code.contains("Ciphertext::from_sealed(") && !sealers.contains(&rel) && !outbox_fixture {
        found.push(format!(
            "{rel}: wraps bytes as ciphertext outside the seal port"
        ));
    }
    if code.contains("Ciphertext(") && rel != "peer/core/chat/mod.rs" {
        found.push(format!("{rel}: builds a Ciphertext directly"));
    }
    // per function: chat content serialized next to a carrier call must be sealed in between.
    for (index, body) in code.split("fn ").enumerate().skip(1) {
        let plain = ["ChatContent {", "serde_json::to_vec("]
            .iter()
            .filter_map(|marker| body.find(marker))
            .min();
        if let (Some(plain), Some(deliver)) = (plain, body.find(".deliver(")) {
            let sealed = body[plain..].find(".seal(").map(|at| at + plain);
            if !sealed.is_some_and(|at| at < deliver) {
                found.push(format!(
                    "{rel}: fn #{index} carries chat content it did not seal"
                ));
            }
        }
    }
    if rel.starts_with("peer/core/chat/") && !is_test_file(rel) {
        if code.contains("transport") || code.contains("relay") {
            found.push(format!("{rel}: chat reaches a transport or relay directly"));
        }
        if let Some(at) = code.find("OutboxDraft {") {
            let draft = &code[at..];
            let draft = &draft[..draft.find('}').unwrap_or(draft.len())];
            if draft.contains("text") {
                found.push(format!("{rel}: the chat outbox draft mentions the text"));
            }
        }
    }
    found
}

#[test]
fn no_plaintext_chat_path() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = Vec::new();
    for path in rust_files(&src) {
        let rel = relative(&path, &src);
        found.extend(plaintext_chat_findings(
            &rel,
            &fs::read_to_string(&path).unwrap(),
        ));
    }
    let envelope = parse(&src.join("peer/core/chat/mod.rs"))
        .items
        .into_iter()
        .find_map(|item| match item {
            Item::Struct(item) if item.ident == "ChatCarrierEnvelope" => Some(item),
            _ => None,
        })
        .expect("ChatCarrierEnvelope is defined in peer/core/chat/mod.rs");
    let fields: Vec<(String, String)> = envelope
        .fields
        .iter()
        .map(|field| {
            let ty = match &field.ty {
                syn::Type::Path(ty) => ty.path.segments.last().unwrap().ident.to_string(),
                _ => String::new(),
            };
            (field.ident.as_ref().unwrap().to_string(), ty)
        })
        .collect();
    let expected = [
        ("to", "PeerKey"),
        ("device", "String"),
        ("out", "u64"),
        ("sealed", "Ciphertext"),
    ];
    assert_eq!(
        fields,
        expected.map(|(name, ty)| (name.to_owned(), ty.to_owned())),
        "a chat carrier envelope holds routing and ciphertext only"
    );
    assert!(found.is_empty(), "plaintext chat path: {found:#?}");
}

#[test]
fn plaintext_chat_rules_self_checks() {
    let sealed = "fn carry() { let c = to_vec(&ChatContent { v: 1 }); let s = port.seal(&c); carrier.deliver(&s); }";
    assert!(plaintext_chat_findings("peer/core/chat/send.rs", sealed).is_empty());
    let bypass = "fn carry() { let c = serde_json::to_vec(&x); carrier.deliver(&Ciphertext::from_sealed(c)); }";
    assert_eq!(
        plaintext_chat_findings("peer/core/chat/send.rs", bypass).len(),
        2
    );
    let late = "fn carry() { let c = ChatContent { v: 1 }; carrier.deliver(&c); port.seal(&c); }";
    assert_eq!(plaintext_chat_findings("testing/x.rs", late).len(), 1);
    let draft = "fn send() { OutboxDraft { payload_ref: text } }";
    assert_eq!(
        plaintext_chat_findings("peer/core/chat/send.rs", draft).len(),
        1
    );
    let prose = "// Ciphertext::from_sealed( relay transport\nfn ok() {}";
    assert!(plaintext_chat_findings("peer/core/chat/mod.rs", prose).is_empty());
    let fixture = "fn fixture() { Ciphertext::from_sealed(bytes) }";
    assert!(plaintext_chat_findings("peer/core/outbox/tests.rs", fixture).is_empty());
    assert_eq!(
        plaintext_chat_findings("peer/core/other/tests.rs", fixture).len(),
        1
    );
    assert_eq!(
        plaintext_chat_findings("peer/core/outbox/tests.rs", late).len(),
        1
    );
}
