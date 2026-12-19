use serde_json::Value;

use super::kinds;
use super::messages::CoreMessage;

pub type DecodeKind = fn(Value) -> Result<CoreMessage, serde_json::Error>;
pub type EncodeKind = fn(&CoreMessage) -> Result<Value, serde_json::Error>;

#[derive(Clone, Copy)]
#[non_exhaustive]
pub struct KindEntry {
    pub ty: &'static str,
    pub request: bool,
    pub max_v: u8,
    pub decode: DecodeKind,
    pub encode: EncodeKind,
}

impl KindEntry {
    pub const fn new(
        ty: &'static str,
        request: bool,
        max_v: u8,
        decode: DecodeKind,
        encode: EncodeKind,
    ) -> Self {
        Self {
            ty,
            request,
            max_v,
            decode,
            encode,
        }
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
    kinds::core::HEARTBEAT,
    kinds::core::OFFLINE_ANNOUNCEMENT,
    kinds::core::HELLO,
    kinds::core::HELLO_OK,
    kinds::knock::KNOCK_REQUEST,
    kinds::knock::KNOCK_ACK,
    kinds::knock::KNOCK_OUTCOME,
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
mod tests {
    use super::*;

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
}
