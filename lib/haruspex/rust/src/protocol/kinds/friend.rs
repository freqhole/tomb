use super::super::registry::{decode_core, encode_core, KindEntry};

pub(crate) const FRIEND_REQUEST: KindEntry =
    KindEntry::new("friend-request", true, 1, decode_core, encode_core);
pub(crate) const FRIEND_ACCEPT: KindEntry =
    KindEntry::new("friend-accept", false, 1, decode_core, encode_core);
pub(crate) const FRIEND_ACCEPT_ACK: KindEntry =
    KindEntry::new("friend-accept-ack", false, 1, decode_core, encode_core);
pub(crate) const FRIEND_REJECT: KindEntry =
    KindEntry::new("friend-reject", false, 1, decode_core, encode_core);
pub(crate) const FRIEND_REMOVE: KindEntry =
    KindEntry::new("friend-remove", false, 1, decode_core, encode_core);
