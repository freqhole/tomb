//! the zod schemas of the relay wire, for schema-codegen. every bound here is the one
//! `within_bounds` checks, so the shared fixtures decode the same in both languages.

use zod_gen::{zod_enum, zod_literal, zod_object, ZodGenerator, ZodSchema};

use super::{
    RelayAckReason, MAX_APP, MAX_ID, MAX_KIND, MAX_LIMITS_ENTRIES, MAX_RELAY_BATCH, MAX_RELAY_LIST,
    MAX_RELAY_PAYLOAD_BYTES, MAX_RELAY_V2_PAYLOAD_BYTES, MAX_SLOT, MAX_SUITE, MAX_TARGET,
    RELAY_LOCATOR_KIND,
};
use crate::relay::LOCATOR_PREFIX;

const UINT: &str = "z.number().int().nonnegative()";
const V1_OR_V2: &str = "z.number().int().nonnegative().max(2).default(1)";
const V2: &str = "z.literal(2)";
fn text(max: usize) -> String {
    format!("z.string().min(1).max({max})")
}

fn opt(schema: &str) -> String {
    format!("z.preprocess((value) => value === null ? undefined : value, {schema}.optional())")
}

fn chars(bytes: usize) -> usize {
    (bytes * 4).div_ceil(3)
}

fn payload() -> String {
    format!(
        "z.string().max({}).regex(/^[A-Za-z0-9_-]*$/).refine((value) => value.length % 4 === 0 || (value.length % 4 === 2 && /[AQgw]$/.test(value)) || (value.length % 4 === 3 && /[AEIMQUYcgkosw048]$/.test(value)), {{ message: 'invalid base64url' }})",
        chars(crate::relay::MAX_BACKUP_PAYLOAD_BYTES as usize)
    )
}

fn bounded_payloads(payloads: &str) -> String {
    format!(
        ".refine((frame) => {payloads}, {{ message: 'relay payload exceeds its kind and version limit' }})"
    )
}

fn proof() -> String {
    zod_object(&[
        ("write_pub", &opt(&text(MAX_TARGET))),
        ("seq", UINT),
        ("sig", "SignatureWireSchema"),
    ])
}

fn frame(ty: &str, v: &str, fields: &[(&str, &str)]) -> String {
    let ty = zod_literal(ty);
    let mut all = vec![("type", ty.as_str()), ("v", v)];
    all.extend_from_slice(fields);
    zod_object(&all)
}

fn put() -> String {
    let v1 = chars(MAX_RELAY_PAYLOAD_BYTES);
    let v2 = chars(MAX_RELAY_V2_PAYLOAD_BYTES);
    format!(
        "{}{}",
        frame(
            "haruspex:relay-put",
            V1_OR_V2,
            &[
                ("kind", &text(MAX_KIND)),
                ("target", &text(MAX_TARGET)),
                ("payload", &payload()),
                ("suite", &opt(&text(MAX_SUITE))),
                ("ttl_ms", &opt(UINT)),
                ("slot", &opt(&text(MAX_SLOT))),
                ("app", &opt(&text(MAX_APP))),
                ("proof", &opt(&proof())),
                (
                    "admission",
                    &opt(&format!(
                        "{}.regex(/^[A-Za-z0-9_-]+$/)",
                        text(super::MAX_ADMISSION)
                    )),
                ),
            ],
        ),
        bounded_payloads(&format!(
            "frame.payload.length <= (frame.v < 2 ? {v1} : frame.kind === '{RELAY_LOCATOR_KIND}' ? {} : {v2})",
            chars(crate::relay::MAX_BACKUP_PAYLOAD_BYTES as usize)
        ))
    )
}

fn ack() -> String {
    let reasons = RelayAckReason::ALL.map(|reason| {
        serde_json::to_value(reason)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .expect("a refusal reason serializes to its name")
    });
    let reasons: Vec<&str> = reasons.iter().map(String::as_str).collect();
    frame(
        "haruspex:relay-ack",
        V1_OR_V2,
        &[
            ("id", &text(MAX_ID)),
            ("result", &zod_enum(&["stored", "duplicate", "refused"])),
            ("reason", &format!("{}.optional()", zod_enum(&reasons))),
            ("granted_ttl_ms", &opt(UINT)),
            ("retry_after_ms", &opt(UINT)),
            ("stored_seq", &opt(UINT)),
            ("taken_down", &opt("z.boolean()")),
        ],
    )
}

fn items() -> String {
    let item = zod_object(&[
        ("id", &text(MAX_ID)),
        ("kind", &text(MAX_KIND)),
        ("payload", &payload()),
        ("suite", &opt(&text(MAX_SUITE))),
        ("slot", &opt(&text(MAX_SLOT))),
        ("remaining_ttl_ms", &opt(UINT)),
    ]);
    let v1 = chars(MAX_RELAY_PAYLOAD_BYTES);
    let v2 = chars(MAX_RELAY_V2_PAYLOAD_BYTES);
    format!(
        "{}{}",
        frame(
            "haruspex:relay-items",
            V1_OR_V2,
            &[("items", &format!("z.array({item}).max({MAX_RELAY_BATCH})"))],
        ),
        bounded_payloads(&format!(
            "frame.items.every((item) => item.payload.length <= (frame.v < 2 ? {v1} : item.kind === '{RELAY_LOCATOR_KIND}' ? {} : {v2}))",
            chars(crate::relay::MAX_BACKUP_PAYLOAD_BYTES as usize)
        ))
    )
}

fn ids(max: usize) -> String {
    format!("z.array({}).max({max})", text(MAX_ID))
}

fn get() -> String {
    let by_id = frame(
        "haruspex:relay-get",
        V2,
        &[("by", "z.literal('id')"), ("ids", &ids(MAX_RELAY_BATCH))],
    );
    let by_locator = frame(
        "haruspex:relay-get",
        V2,
        &[
            ("by", "z.literal('locator')"),
            ("kind", &zod_literal(RELAY_LOCATOR_KIND)),
            (
                "target",
                &format!("z.string().regex(/^{LOCATOR_PREFIX}[0-9a-f]{{64}}$/)"),
            ),
        ],
    );
    format!("z.discriminatedUnion('by', [{by_id}, {by_locator}])")
}

fn listing() -> String {
    let entry = zod_object(&[
        ("id", &text(MAX_ID)),
        ("kind", &text(MAX_KIND)),
        ("suite", &text(MAX_SUITE)),
        ("slot", &opt(&text(MAX_SLOT))),
        ("size", UINT),
        ("remaining_ttl_ms", UINT),
    ]);
    frame(
        "haruspex:relay-listing",
        V2,
        &[
            (
                "entries",
                &format!("z.array({entry}).max({MAX_RELAY_LIST})"),
            ),
            ("next", &opt(&text(MAX_ID))),
        ],
    )
}

fn retract() -> String {
    format!(
        "{}.refine((frame) => frame.ids !== undefined || (frame.kind !== undefined && frame.slot !== undefined && frame.target !== undefined), {{ message: 'retract names ids or one slot' }})",
        frame(
            "haruspex:relay-retract",
            V2,
            &[
                ("ids", &opt(&ids(MAX_RELAY_LIST))),
                ("kind", &opt(&text(MAX_KIND))),
                ("slot", &opt(&text(MAX_SLOT))),
                ("target", &opt(&text(MAX_TARGET))),
                ("proof", &opt(&proof())),
            ],
        )
    )
}

fn limits() -> String {
    let quota = zod_object(&[("items", UINT), ("bytes", UINT)]);
    let kind = zod_object(&[
        ("allowed", "z.boolean()"),
        (
            "suites",
            &format!("z.array({}).max({MAX_LIMITS_ENTRIES})", text(MAX_SUITE)),
        ),
        ("max_payload_bytes", UINT),
        ("max_ttl_ms", UINT),
        ("slots", "z.boolean()"),
        ("quota_remaining", &opt(&quota)),
    ]);
    frame(
        "haruspex:relay-limits",
        V2,
        &[
            ("class", &zod_enum(&["friend", "hub"])),
            ("relay_version", &format!("{UINT}.max({})", u32::MAX)),
            (
                "apps",
                &format!(
                    "z.union([z.literal('any'), z.array({}).max({MAX_LIMITS_ENTRIES})])",
                    text(MAX_APP)
                ),
            ),
            (
                "kinds",
                &format!(
                    "z.record({}, {kind}).refine((kinds) => Object.keys(kinds).length <= {MAX_LIMITS_ENTRIES})",
                    text(MAX_KIND)
                ),
            ),
            ("asker_class", &opt(&text(MAX_APP))),
        ],
    )
}

macro_rules! relay_schemas {
    ($($name:ident => $schema:expr),+ $(,)?) => {
        $(
            struct $name;

            impl ZodSchema for $name {
                fn zod_schema() -> String {
                    $schema
                }
            }
        )+

        /// adds the relay frames to the protocol's generated schemas.
        pub(crate) fn register_types(generator: &mut ZodGenerator) {
            $(generator.add_schema::<$name>(stringify!($name));)+
        }
    };
}

relay_schemas! {
    RelayPut => put(),
    RelayAck => ack(),
    RelayItems => items(),
    RelayTaken => frame("haruspex:relay-taken", V1_OR_V2, &[("ids", &ids(MAX_RELAY_BATCH))]),
    RelayGet => get(),
    RelayList => frame(
        "haruspex:relay-list",
        V2,
        &[
            ("after", &opt(&text(MAX_ID))),
            ("limit", &opt(&format!("z.number().int().min(1).max({MAX_RELAY_LIST})"))),
        ],
    ),
    RelayListing => listing(),
    RelayRetract => retract(),
    RelayPurge => frame(
        "haruspex:relay-purge",
        V2,
        &[(
            "scope",
            &format!(
                "z.union([z.literal('mine'), {}])",
                zod_object(&[("handed_by", &text(MAX_TARGET))])
            ),
        )],
    ),
    RelayRemoved => frame("haruspex:relay-removed", V2, &[("removed", UINT)]),
    RelayForget => frame(
        "haruspex:relay-forget",
        V2,
        &[("device", &text(MAX_TARGET)), ("sig", "SignatureWireSchema")],
    ),
    RelayInfo => frame("haruspex:relay-info", V2, &[]),
    RelayLimits => limits(),
}
