//! social-owned schemas for TypeScript generation.

mod policy;

use zod_gen::{zod_array, zod_enum, zod_number, zod_object, zod_string, ZodGenerator, ZodSchema};

use crate::identity::PeerKey;
use crate::record::Enveloped;

use super::{
    AppGrantBody, Avatar, FriendOutcome, FriendRequestStatus, OutboundRequest, OutboundRequestBody,
    PartyRef, PendingRequest, PendingRequestBody, ProfileCard, ProfileRules, RelayedOutcome,
    RelayedOutcomeBody, RelayedRequest, RelayedRequestBody, RequestId, Scope, ScopedVerb,
    SocialPolicyBody, UnixMillis, Verb, PROFILE_AVATAR_MAX_BYTES, PROFILE_BIO_MAX_CHARS,
    PROFILE_BIO_MAX_LINES, PROFILE_DISPLAY_NAME_MAX_CHARS,
};

impl ZodSchema for Scope {
    fn zod_schema() -> String {
        let dataset = format!(
            "{}.strict()",
            zod_object(&[("kind", "z.literal('dataset')"), ("name", zod_string())])
        );
        let namespace = format!(
            "{}.strict()",
            zod_object(&[
                ("kind", "z.literal('ext_namespace')"),
                ("namespace", zod_string()),
            ])
        );
        let action = format!(
            "{}.strict()",
            zod_object(&[("kind", "z.literal('action')"), ("name", zod_string())])
        );
        format!("z.union([{dataset}, {namespace}, {action}])")
    }
}

impl ZodSchema for Verb {
    fn zod_schema() -> String {
        zod_enum(&["read", "write"])
    }
}

impl ZodSchema for ScopedVerb {
    fn zod_schema() -> String {
        format!(
            "{}.strict()",
            zod_object(&[
                ("scope", &Scope::zod_schema()),
                ("verb", &Verb::zod_schema())
            ])
        )
    }
}

impl ZodSchema for AppGrantBody {
    fn zod_schema() -> String {
        let time = format!(
            "{}.int().nonnegative().max(Number.MAX_SAFE_INTEGER)",
            zod_number()
        );
        format!(
            "{}.passthrough()",
            zod_object(&[
                ("app", &format!("{}.min(1)", zod_string())),
                ("scopes", &zod_array(&ScopedVerb::zod_schema())),
                ("granted_at", &time),
                ("expires_at", &format!("{time}.nullable()")),
            ])
        )
    }
}

impl ZodSchema for ProfileRules {
    fn zod_schema() -> String {
        let bounded = |maximum| format!("z.number().int().nonnegative().max({maximum}).optional()");
        format!(
            "{}.strict()",
            zod_object(&[
                (
                    "display_name_max_chars",
                    &bounded(PROFILE_DISPLAY_NAME_MAX_CHARS)
                ),
                ("bio_max_chars", &bounded(PROFILE_BIO_MAX_CHARS)),
                ("bio_max_lines", &bounded(PROFILE_BIO_MAX_LINES)),
                ("avatar_max_bytes", &bounded(PROFILE_AVATAR_MAX_BYTES)),
            ])
        )
    }
}

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<AppGrantBody>("AppGrantBody");
    generator.add_schema::<Enveloped<AppGrantBody>>("AppGrant");
    generator.add_schema::<Avatar>("Avatar");
    generator.add_schema::<PeerKey>("PeerKey");
    generator.add_schema::<PartyRef>("PartyRef");
    generator.add_schema::<ProfileCard>("ProfileCard");
    generator.add_schema::<ProfileRules>("ProfileRules");
    generator.add_schema::<SocialPolicyBody>("SocialPolicyBody");
    generator.add_schema::<Enveloped<SocialPolicyBody>>("SocialPolicyRecord");
    generator.add_schema::<FriendRequestStatus>("FriendRequestStatus");
    generator.add_schema::<FriendOutcome>("FriendOutcome");
    generator.add_schema::<RequestId>("RequestId");
    generator.add_schema::<UnixMillis>("UnixMillis");
    generator.add_schema::<PendingRequest>("PendingRequest");
    generator.add_schema::<PendingRequestBody>("PendingRequestBody");
    generator.add_schema::<OutboundRequest>("OutboundRequest");
    generator.add_schema::<OutboundRequestBody>("OutboundRequestBody");
    generator.add_schema::<RelayedRequest>("RelayedRequest");
    generator.add_schema::<RelayedRequestBody>("RelayedRequestBody");
    generator.add_schema::<RelayedOutcome>("RelayedOutcome");
    generator.add_schema::<RelayedOutcomeBody>("RelayedOutcomeBody");
}
