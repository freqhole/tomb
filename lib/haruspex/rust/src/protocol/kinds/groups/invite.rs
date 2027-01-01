use zod_gen::ZodSchema;

use crate::social::UnixMillis;

use super::{id_schema, present, valid_id, GroupCard};

group_frame! {
    GroupInvite {
        invite_id: String => id_schema(),
        card: GroupCard => "GroupCardSchema",
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        expires_at: Option<UnixMillis> => format!("{}.optional()", UnixMillis::zod_schema()),
    }
}

impl GroupInvite {
    pub(super) fn valid_fields(&self) -> bool {
        valid_id(&self.invite_id) && self.card.within_bounds()
    }
}
