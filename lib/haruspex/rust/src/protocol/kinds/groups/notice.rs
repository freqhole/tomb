use serde::{Deserialize, Serialize};
use zod_gen::ZodSchema;

use super::GroupCard;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[non_exhaustive]
pub enum GroupNoticeKind {
    Removed {},
    Deleted {},
    Updated { card: GroupCard },
}

impl ZodSchema for GroupNoticeKind {
    fn zod_schema() -> String {
        "z.discriminatedUnion('kind', [\
            z.strictObject({ kind: z.literal('removed') }), \
            z.strictObject({ kind: z.literal('deleted') }), \
            z.strictObject({ kind: z.literal('updated'), card: GroupCardSchema })\
        ])"
        .to_owned()
    }
}

group_frame! {
    GroupNotice {
        notice: GroupNoticeKind => "z.lazy(() => GroupNoticeKindSchema)",
    }
}

impl GroupNotice {
    pub(super) fn valid_fields(&self) -> bool {
        match &self.notice {
            GroupNoticeKind::Removed {} | GroupNoticeKind::Deleted {} => true,
            GroupNoticeKind::Updated { card } => card.within_bounds(),
        }
    }
}
