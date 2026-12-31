use serde_json::Value;

use super::kinds;
use super::messages::CoreMessage;

pub type DecodeKind<M = CoreMessage> = fn(Value) -> Result<M, serde_json::Error>;
pub type EncodeKind<M = CoreMessage> = fn(&M) -> Result<Value, serde_json::Error>;

#[non_exhaustive]
pub struct KindEntry<M = CoreMessage> {
    pub ty: &'static str,
    pub request: bool,
    pub max_v: u8,
    pub decode: DecodeKind<M>,
    pub encode: EncodeKind<M>,
    /// only haruspex's own entries may use the reserved `haruspex:` namespace.
    reserved: bool,
}

impl<M> Copy for KindEntry<M> {}

impl<M> Clone for KindEntry<M> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<M> KindEntry<M> {
    pub const fn new(
        ty: &'static str,
        request: bool,
        max_v: u8,
        decode: DecodeKind<M>,
        encode: EncodeKind<M>,
    ) -> Self {
        Self {
            ty,
            request,
            max_v,
            decode,
            encode,
            reserved: false,
        }
    }

    pub(crate) const fn haruspex(
        ty: &'static str,
        request: bool,
        max_v: u8,
        decode: DecodeKind<M>,
        encode: EncodeKind<M>,
    ) -> Self {
        Self {
            reserved: true,
            ..Self::new(ty, request, max_v, decode, encode)
        }
    }

    pub(crate) fn may_use(&self) -> bool {
        self.reserved || !self.ty.starts_with("haruspex:")
    }
}

pub fn decode_core(value: Value) -> Result<CoreMessage, serde_json::Error> {
    serde_json::from_value(value)
}

pub fn encode_core(message: &CoreMessage) -> Result<Value, serde_json::Error> {
    serde_json::to_value(message)
}

macro_rules! define_kinds {
    ($($kind:path),+ $(,)?) => {
        pub static KINDS: &[KindEntry] = &[$($kind),+];
        pub const CORE_MESSAGE_TYPES: [&str; [$($kind.ty),+].len()] = [$($kind.ty),+];
    };
}

define_kinds![
    kinds::profile::PROFILE_REQUEST,
    kinds::profile::PROFILE_RESPONSE,
    kinds::friend::FRIEND_REQUEST,
    kinds::friend::FRIEND_ACCEPT,
    kinds::friend::FRIEND_ACCEPT_ACK,
    kinds::friend::FRIEND_REJECT,
    kinds::friend::FRIEND_REMOVE,
    kinds::core::HEARTBEAT,
    kinds::core::OFFLINE_ANNOUNCEMENT,
    kinds::core::HELLO,
    kinds::core::HELLO_OK,
    kinds::knock::KNOCK_REQUEST,
    kinds::knock::KNOCK_ACK,
    kinds::knock::KNOCK_OUTCOME,
    kinds::knock::INVITE_REQUEST,
    kinds::knock::INVITE_REPLY,
    kinds::profile::IDENTITY_UPDATE,
    kinds::acl::ACL_CHANGE,
    kinds::gossip::GOSSIP_DIGEST,
    kinds::blob::BLOB_SEEK,
    kinds::blob::BLOB_OFFER,
    kinds::core::ERROR,
];

pub fn get_kind(ty: &str) -> Option<&'static KindEntry> {
    KINDS.iter().find(|entry| entry.ty == ty)
}

#[cfg(test)]
macro_rules! test_kinds {
    ($($kind:ident),+ $(,)?) => {
        $(mod $kind;)+
        const EXTRA: &[KindEntry<Box<dyn crate::protocol::RegisteredKind>>] = &[$($kind::ENTRY),+];
    };
}

#[cfg(test)]
test_kinds!(test_kind, test_other);

#[cfg(test)]
mod test_service;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        decode_with_registry, encode_message_with_registry, encode_with_registry,
        is_request_with_registry, read_message_with_registry, write_message_with_registry,
        RegisteredKind, RegisteredMessage, UnsupportedReason,
    };

    #[test]
    fn kind_registry_is_unique() {
        let types: Vec<_> = KINDS.iter().map(|entry| entry.ty).collect();
        let unique: std::collections::HashSet<_> = types.iter().copied().collect();
        assert_eq!(unique.len(), types.len());
    }

    #[test]
    fn registered_kind_decodes_and_encodes_through_its_entry() {
        let kind = get_kind("profile-request").expect("registered profile request");
        let raw = serde_json::json!({"type": "profile-request", "v": 1});
        let decoded = (kind.decode)(raw.clone()).expect("decode profile request");
        assert_eq!(
            (kind.encode)(&decoded).expect("encode profile request"),
            raw
        );
        assert!(kind.request);
        assert_eq!(kind.max_v, 1);
    }

    #[test]
    fn separate_kind_uses_the_production_dispatch_and_coexists_with_core() {
        let input = serde_json::json!({"type":"registry-probe","text":"hello"});
        let decoded = decode_with_registry(input, EXTRA).unwrap();
        let RegisteredMessage::Registered(probe) = &decoded else {
            panic!("expected separately typed probe");
        };
        assert_eq!(
            probe.as_any().downcast_ref::<test_kind::Probe>(),
            Some(&test_kind::Probe {
                v: 1,
                text: "hello".to_owned()
            })
        );
        let encoded = encode_with_registry(&decoded, EXTRA).unwrap();
        assert_eq!(
            encoded,
            serde_json::json!({"type":"registry-probe","v":1,"text":"hello"})
        );
        assert_eq!(
            encode_with_registry(
                &decode_with_registry(encoded.clone(), EXTRA).unwrap(),
                EXTRA
            )
            .unwrap(),
            encoded
        );
        assert!(is_request_with_registry("registry-probe", EXTRA).unwrap());

        let other = serde_json::json!({"type":"registry-other","v":1,"count":3});
        let decoded_other = decode_with_registry(other.clone(), EXTRA).unwrap();
        let RegisteredMessage::Registered(message) = &decoded_other else {
            panic!("expected second registered kind");
        };
        assert_eq!(
            message
                .as_any()
                .downcast_ref::<test_other::Other>()
                .unwrap()
                .count,
            3
        );
        assert_eq!(encode_with_registry(&decoded_other, EXTRA).unwrap(), other);

        let core = serde_json::json!({"type":"profile-request","v":1});
        let decoded = decode_with_registry(core.clone(), EXTRA).unwrap();
        assert!(matches!(decoded, RegisteredMessage::Core(_)));
        assert_eq!(encode_with_registry(&decoded, EXTRA).unwrap(), core);
        let normal: crate::protocol::FriendzMessage = serde_json::from_value(core.clone()).unwrap();
        assert_eq!(serde_json::to_value(normal).unwrap(), core);
    }

    #[test]
    fn additional_kind_versions_unknowns_and_collisions_are_checked() {
        let future = serde_json::json!({"type":"registry-probe","v":2,"text":"hello"});
        assert!(matches!(
            decode_with_registry(future, EXTRA).unwrap(),
            RegisteredMessage::Unsupported(message)
                if matches!(message.reason, UnsupportedReason::Version { v: 2 })
        ));
        assert!(
            decode_with_registry(serde_json::json!({"type":"registry-probe","text":3}), EXTRA)
                .is_err()
        );
        assert!(matches!(
            decode_with_registry(serde_json::json!({"type":"unknown"}), EXTRA).unwrap(),
            RegisteredMessage::Unsupported(_)
        ));
        assert!(matches!(
            decode_with_registry(serde_json::json!({"type":"app:message"}), EXTRA).unwrap(),
            RegisteredMessage::AppExtension { .. }
        ));
        assert!(decode_with_registry(
            serde_json::json!({"type":"profile-request"}),
            &[EXTRA[0], EXTRA[0]]
        )
        .is_err());
        let collision =
            KindEntry::new("profile-request", true, 1, EXTRA[0].decode, EXTRA[0].encode);
        assert!(
            decode_with_registry(serde_json::json!({"type":"profile-request"}), &[collision])
                .is_err()
        );
        let wrong_decoder =
            KindEntry::new("registry-probe", true, 1, EXTRA[1].decode, EXTRA[0].encode);
        assert!(decode_with_registry(
            serde_json::json!({"type":"registry-probe","v":1,"count":3}),
            &[wrong_decoder]
        )
        .is_err());
        fn wrong_encode(_: &test_kind::Dynamic) -> Result<Value, serde_json::Error> {
            Ok(serde_json::json!({"type":"wrong"}))
        }
        let wrong_encoder =
            KindEntry::new("registry-probe", true, 1, EXTRA[0].decode, wrong_encode);
        let probe = RegisteredMessage::Registered(Box::new(test_kind::Probe {
            v: 1,
            text: "hello".to_owned(),
        }) as test_kind::Dynamic);
        assert!(encode_with_registry(&probe, &[wrong_encoder]).is_err());
    }

    #[tokio::test]
    async fn separate_kind_round_trips_through_the_framed_codec() {
        let message = RegisteredMessage::Registered(Box::new(test_kind::Probe {
            v: 1,
            text: "hello".to_owned(),
        }) as test_kind::Dynamic);
        let frame = encode_message_with_registry(&message, EXTRA).unwrap();
        let (mut writer, mut reader) = tokio::io::duplex(1024);
        write_message_with_registry(&mut writer, &message, EXTRA)
            .await
            .unwrap();
        let replay = read_message_with_registry(&mut reader, EXTRA)
            .await
            .unwrap();
        assert_eq!(encode_message_with_registry(&replay, EXTRA).unwrap(), frame);
        assert_eq!(
            serde_json::from_slice::<Value>(&frame[4..]).unwrap(),
            serde_json::json!({"type":"registry-probe","v":1,"text":"hello"})
        );
    }
}
