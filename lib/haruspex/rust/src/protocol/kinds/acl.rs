use super::super::registry::{decode_core, encode_core, KindEntry};

pub(crate) const ACL_CHANGE: KindEntry =
    KindEntry::new("acl-change", false, 1, decode_core, encode_core);
