use super::super::registry::{decode_core, encode_core, KindEntry};

pub(crate) const BLOB_SEEK: KindEntry =
    KindEntry::new("blob-seek", false, 1, decode_core, encode_core);
pub(crate) const BLOB_OFFER: KindEntry =
    KindEntry::new("blob-offer", false, 1, decode_core, encode_core);
