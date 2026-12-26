use zod_gen::{zod_array, zod_enum, zod_object, zod_string, ZodSchema};

use super::super::{
    AbuseLimits, AcceptSettings, BlockedHandling, KnockSettings, PolicyBounds, ProfilePolicy,
    ProfileRules, RelayPolicy, TombstonePolicy,
};

fn object(fields: &[(&str, String)], defaulted: bool) -> String {
    let fields: Vec<_> = fields
        .iter()
        .map(|(name, schema)| {
            (
                *name,
                if defaulted {
                    format!("{schema}.optional()")
                } else {
                    schema.clone()
                },
            )
        })
        .collect();
    let refs: Vec<_> = fields
        .iter()
        .map(|(name, schema)| (*name, schema.as_str()))
        .collect();
    format!("{}.strict()", zod_object(&refs))
}
fn array(schema: String) -> String {
    zod_array(&schema)
}

fn number() -> String {
    "z.number().int().nonnegative().max(0xffffffff)".to_owned()
}

fn string() -> String {
    zod_string().to_owned()
}

fn choice(values: &[&str]) -> String {
    zod_enum(values)
}

fn request_mode() -> String {
    choice(&["everyone", "nobody"])
}

fn indirect_request() -> String {
    choice(&["same_as_direct", "drop"])
}

fn share_audience() -> String {
    choice(&["friends", "groups", "everyone", "nobody"])
}

fn action() -> String {
    choice(&["accept", "pending", "reject", "ignore"])
}

fn relay_kind_rule() -> String {
    choice(&["pass_through", "drop"])
}

fn profile_field() -> String {
    "z.union([z.enum(['name', 'avatar', 'bio', 'accent', 'apps']), z.string().startsWith('ext:').min(5)])".to_owned()
}

fn accept_condition() -> String {
    let empty = |kind: &str| object(&[("type", format!("z.literal('{kind}')"))], false);
    let with = |kind: &str, name: &str, schema: String| {
        object(
            &[("type", format!("z.literal('{kind}')")), (name, schema)],
            false,
        )
    };
    let conditions = [
        empty("is_friend"),
        empty("has_outbound_request"),
        with("friend_status_is", "status", string()),
        with("vouched_by", "source", string()),
        empty("known_identity"),
        object(
            &[
                ("type", "z.literal('has_access_elsewhere')".to_owned()),
                ("service", string()),
                ("min_role", crate::acl::Role::zod_schema()),
            ],
            false,
        ),
        with("relayed_by", "kind", choice(&["hub", "friend"])),
        empty("valid_invite_code"),
    ];
    format!("z.union([{}])", conditions.join(", "))
}

impl ZodSchema for super::super::RequestMode {
    fn zod_schema() -> String {
        request_mode()
    }
}

impl ZodSchema for AcceptSettings {
    fn zod_schema() -> String {
        let rule = object(&[("when", accept_condition()), ("then", action())], false);
        object(
            &[
                ("rules", array(rule)),
                ("digests_from", choice(&["friends"])),
                ("relayed_requests", indirect_request()),
                ("gossip_invites", indirect_request()),
                ("shares_from", share_audience()),
            ],
            true,
        )
    }
}

impl ZodSchema for ProfilePolicy {
    fn zod_schema() -> String {
        let rule = object(
            &[("audience", string()), ("fields", array(profile_field()))],
            false,
        );
        object(&[("disclosure", array(rule))], false)
    }
}

fn relay_override() -> String {
    object(
        &[
            ("namespace", format!("{}.nullish()", string())),
            ("kind", string()),
            ("rule", relay_kind_rule()),
        ],
        false,
    )
}

fn namespaces(default_name: &str) -> String {
    object(
        &[
            (default_name, relay_kind_rule()),
            (
                "overrides",
                format!("z.record(z.string(), {})", relay_kind_rule()),
            ),
        ],
        true,
    )
}

impl ZodSchema for RelayPolicy {
    fn zod_schema() -> String {
        let groups = object(&[("groups", array(string()))], false);
        object(
            &[
                (
                    "scope",
                    format!("z.union([z.literal('friends'), {groups}])"),
                ),
                ("carries", array(profile_field())),
                ("ttl_days", number()),
                ("outcome_retention_days", number()),
                ("kinds", array(relay_override())),
                ("namespaces", namespaces("default")),
                ("max_item_bytes", number()),
                ("max_batch_bytes", number()),
            ],
            true,
        )
    }
}

impl ZodSchema for AbuseLimits {
    fn zod_schema() -> String {
        object(
            &[
                ("max_pending_per_peer", number()),
                ("requests_per_peer_per_hour", number()),
            ],
            true,
        )
    }
}

impl ZodSchema for BlockedHandling {
    fn zod_schema() -> String {
        object(
            &[("mode", "z.literal('drop_and_withdraw')".to_owned())],
            false,
        )
    }
}

impl ZodSchema for TombstonePolicy {
    fn zod_schema() -> String {
        object(&[("retain_days", format!("{}.nullable()", number()))], true)
    }
}

impl ZodSchema for KnockSettings {
    fn zod_schema() -> String {
        object(
            &[
                ("accept_from", choice(&["anyone", "friends"])),
                ("retry_after_hours", number()),
                ("expire_after_hours", format!("{}.nullable()", number())),
            ],
            true,
        )
    }
}

impl ZodSchema for PolicyBounds {
    fn zod_schema() -> String {
        let any = object(&[("mode", "z.literal('any')".to_owned())], false);
        let only = object(
            &[
                ("mode", "z.literal('only')".to_owned()),
                ("ids", array(string())),
            ],
            false,
        );
        let scope = object(
            &[
                ("friends", "z.boolean()".to_owned()),
                ("groups", format!("z.union([{any}, {only}])")),
            ],
            false,
        );
        let kinds = object(
            &[
                ("default_rule", relay_kind_rule()),
                ("overrides", array(relay_override())),
            ],
            true,
        );
        object(
            &[
                ("allowed_request_modes", array(request_mode())),
                ("allowed_relayed_requests", array(indirect_request())),
                ("allowed_gossip_invites", array(indirect_request())),
                ("allowed_share_audiences", array(share_audience())),
                ("accept_minimum_action", action()),
                ("allowed_accept_conditions", array(string())),
                ("allowed_profile_fields", array(profile_field())),
                ("profile_rules", ProfileRules::zod_schema()),
                ("relay_scope", scope),
                ("allowed_namespaces", namespaces("default_rule")),
                ("allowed_kinds", kinds),
                ("max_item_bytes", number()),
                ("max_batch_bytes", number()),
                ("max_ttl_days", number()),
                ("max_outcome_retention_days", number()),
                ("max_requests_per_peer_per_hour", number()),
                (
                    "min_tombstone_retain_days",
                    format!("{}.nullable()", number()),
                ),
                (
                    "allowed_knock_accept_from",
                    array(choice(&["anyone", "friends"])),
                ),
                ("max_knock_retry_after_hours", number()),
            ],
            true,
        )
    }
}
