use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::{id_schema, present, valid_id};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum GroupAnswer {
    #[serde(rename = "accept")]
    Accept,
    #[serde(rename = "decline")]
    Decline,
    #[serde(rename = "leave")]
    Leave,
}

group_frame! {
    GroupReply {
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        invite_id: Option<String> => format!("{}.optional()", id_schema()),
        answer: GroupAnswer => "GroupAnswerSchema",
    }
    refine ".refine((frame) => frame.answer === 'leave' || frame.invite_id !== undefined, { path: ['invite_id'] })"
}

impl GroupReply {
    pub(super) fn valid_fields(&self) -> bool {
        match &self.invite_id {
            Some(id) => valid_id(id),
            None => self.answer == GroupAnswer::Leave,
        }
    }
}
