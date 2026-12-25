//! the additional wire kinds for direct group traffic; authorization and signing belong to Peer.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_object, ZodGenerator, ZodSchema};

use crate::identity::signing::{MAX_SIGNATURE_VALUE_BYTES, MAX_SUITE_BYTES};
use crate::social::{
    is_avatar_reference, UnixMillis, PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES,
    PROFILE_DISPLAY_NAME_MAX_CHARS,
};

use super::super::{KindEntry, RegisteredKind, GROUPS_VERSION};

const V1: u8 = GROUPS_VERSION as u8;
const MAX_ID_CHARS: usize = 128;

macro_rules! group_frame {
    (
        $name:ident {
            $($(#[$attr:meta])* $field:ident : $ty:ty => $schema:expr),+ $(,)?
        }
        $(refine $refinement:literal)?
    ) => {
        #[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        #[non_exhaustive]
        pub struct $name {
            pub v: u8,
            pub group_id: String,
            $($(#[$attr])* pub $field: $ty,)+
            pub signature: crate::identity::Signature,
        }

        impl $name {
            pub fn new(group_id: String, $($field: $ty,)+ signature: crate::identity::Signature) -> Self {
                Self { v: super::V1, group_id, $($field,)+ signature }
            }

            pub(super) fn frame_schema(kind: &str) -> String {
                let schema = zod_gen::zod_object(&[
                    ("type", &zod_gen::zod_literal(kind)),
                    ("v", &format!("z.literal({})", super::V1)),
                    ("group_id", &super::id_schema()),
                    $((stringify!($field), ($schema).as_ref()),)+
                    ("signature", "SignatureWireSchema"),
                ]);
                format!("{schema}.strict(){}", concat!("" $(, $refinement)?))
            }
        }
    };
}

mod invite;
mod notice;
mod reply;

pub use invite::GroupInvite;
pub use notice::{GroupNotice, GroupNoticeKind};
pub use reply::{GroupAnswer, GroupReply};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct GroupCard {
    pub name: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub accent: Option<i64>,
    /// the picture hash; members fetch the bytes from the owner through the avatar exchange.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub avatar: Option<String>,
    /// set by the owner at creation and never changed; an updated notice that changes it is ignored.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub created_at: Option<UnixMillis>,
}

impl GroupCard {
    pub fn new(name: String, description: Option<String>, accent: Option<i64>) -> Self {
        Self {
            name,
            description,
            accent,
            avatar: None,
            created_at: None,
        }
    }

    pub(crate) fn within_bounds(&self) -> bool {
        !self.name.is_empty()
            && self.name.chars().count() <= PROFILE_DISPLAY_NAME_MAX_CHARS
            && self.description.as_ref().is_none_or(|text| {
                text.chars().count() <= PROFILE_BIO_MAX_CHARS
                    && text.split('\n').count() <= PROFILE_BIO_MAX_LINES
            })
            && self
                .accent
                .is_none_or(|color| color.unsigned_abs() < (1 << f64::MANTISSA_DIGITS))
            && self.avatar.as_deref().is_none_or(is_avatar_reference)
    }
}

impl ZodSchema for GroupCard {
    fn zod_schema() -> String {
        let description = format!(
            "{}.refine((text) => text.split('\\n').length <= {PROFILE_BIO_MAX_LINES}).optional()",
            bounded_text_schema("", PROFILE_BIO_MAX_CHARS)
        );
        format!(
            "{}.strict()",
            zod_object(&[
                (
                    "name",
                    &bounded_text_schema(".min(1)", PROFILE_DISPLAY_NAME_MAX_CHARS)
                ),
                ("description", &description),
                ("accent", "z.number().int().optional()"),
                (
                    "avatar",
                    "z.string().regex(/^blake3:[0-9a-fA-F]{64}$/).optional()"
                ),
                (
                    "created_at",
                    &format!("{}.optional()", UnixMillis::zod_schema())
                ),
            ])
        )
    }
}

fn bounded_text_schema(min: &str, max: usize) -> String {
    format!("z.string(){min}.refine((text) => [...text].length <= {max})")
}

fn id_schema() -> String {
    bounded_text_schema(".min(1)", MAX_ID_CHARS)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID_CHARS
}

// signed wire fields may be absent but must not normalize explicit null to absent.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

macro_rules! group_kinds {
    ($($variant:ident($frame:ident) => $kind:literal),+ $(,)?) => {
        #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(tag = "type")]
        #[non_exhaustive]
        pub enum GroupMessage {
            $(#[serde(rename = $kind)] $variant($frame),)+
        }

        impl RegisteredKind for GroupMessage {
            fn message_type(&self) -> &str {
                match self {
                    $(Self::$variant(_) => $kind,)+
                }
            }

            fn as_any(&self) -> &dyn std::any::Any {
                self
            }
        }

        impl GroupMessage {
            fn check(&self) -> Result<(), serde_json::Error> {
                let (v, group_id, signature, valid_fields) = match self {
                    $(Self::$variant(frame) => (frame.v, &frame.group_id, &frame.signature, frame.valid_fields()),)+
                };
                if v == V1
                    && valid_id(group_id)
                    && valid_fields
                    && (1..=MAX_SUITE_BYTES).contains(&signature.suite.len())
                    && signature.value.len() <= MAX_SIGNATURE_VALUE_BYTES
                {
                    Ok(())
                } else {
                    Err(serde::de::Error::custom("group message is outside its bounds"))
                }
            }
        }

        /// the group kinds for the additional-kinds registry, not enabled in Rust Peer yet.
        pub static GROUP_KINDS: &[KindEntry<GroupMessage>] = &[
            $(KindEntry::haruspex($kind, false, V1, decode, encode),)+
        ];

        $(
            impl ZodSchema for $frame {
                fn zod_schema() -> String {
                    Self::frame_schema($kind)
                }
            }
        )+

        pub(in crate::protocol) fn register_types(generator: &mut ZodGenerator) {
            generator.add_schema::<GroupAnswer>("GroupAnswer");
            generator.add_schema::<GroupCard>("GroupCard");
            generator.add_schema::<GroupNoticeKind>("GroupNoticeKind");
            $(generator.add_schema::<$frame>(stringify!($frame));)+
        }
    };
}

group_kinds! {
    Invite(GroupInvite) => "haruspex:group-invite",
    Reply(GroupReply) => "haruspex:group-reply",
    Notice(GroupNotice) => "haruspex:group-notice",
}

fn decode(value: Value) -> Result<GroupMessage, serde_json::Error> {
    let message: GroupMessage = serde_json::from_value(value)?;
    message.check()?;
    Ok(message)
}

fn encode(message: &GroupMessage) -> Result<Value, serde_json::Error> {
    message.check()?;
    serde_json::to_value(message)
}

#[cfg(test)]
mod tests;
