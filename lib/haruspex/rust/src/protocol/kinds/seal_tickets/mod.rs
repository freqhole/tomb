//! the seal tickets direct exchange (plan 2.3): sent only on a session whose hello and hello-ok
//! both advertised `SEAL_TICKETS_FEATURE`, between friends and between a person's own devices.
//! an offer says "here are my current tickets"; a request says "send me tickets for these
//! devices" (none named: all of them). tickets are public, self-authenticating data, so the
//! bundles travel as opaque json objects here: the receiver's carrier check
//! (`social::check_ticket_bundles`) and the seal manager's `on_tickets` decide what is accepted.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{zod_literal, zod_object, ZodGenerator, ZodSchema};

use super::super::features::SEAL_TICKETS_VERSION;
use super::super::{KindEntry, RegisteredKind};

pub const SEAL_TICKETS_KIND: &str = "haruspex:seal-tickets";
pub const SEAL_TICKETS_REQUEST_KIND: &str = "haruspex:seal-tickets-request";
/// the bundles one offer may carry and the devices one request may name.
pub const MAX_SEAL_TICKET_BUNDLES: usize = 16;
pub const MAX_SEAL_TICKET_DEVICE_CHARS: usize = 128;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SealTicketsMessage {
    #[serde(rename = "haruspex:seal-tickets")]
    Offer { v: u32, bundles: Vec<Value> },
    #[serde(rename = "haruspex:seal-tickets-request")]
    Request { v: u32, devices: Vec<String> },
}

impl RegisteredKind for SealTicketsMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Offer { .. } => SEAL_TICKETS_KIND,
            Self::Request { .. } => SEAL_TICKETS_REQUEST_KIND,
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl SealTicketsMessage {
    fn within_bounds(&self) -> bool {
        match self {
            Self::Offer { v, bundles } => {
                *v == SEAL_TICKETS_VERSION
                    && bundles.len() <= MAX_SEAL_TICKET_BUNDLES
                    && bundles.iter().all(Value::is_object)
            }
            Self::Request { v, devices } => {
                *v == SEAL_TICKETS_VERSION
                    && devices.len() <= MAX_SEAL_TICKET_BUNDLES
                    && devices.iter().all(|device| {
                        !device.is_empty()
                            && device.encode_utf16().count() <= MAX_SEAL_TICKET_DEVICE_CHARS
                    })
            }
        }
    }

    fn checked(self) -> Result<Self, serde_json::Error> {
        if self.within_bounds() {
            Ok(self)
        } else {
            Err(serde::de::Error::custom(
                "seal tickets message is outside its bounds",
            ))
        }
    }
}

fn decode(value: Value) -> Result<SealTicketsMessage, serde_json::Error> {
    serde_json::from_value::<SealTicketsMessage>(value)?.checked()
}

fn encode(message: &SealTicketsMessage) -> Result<Value, serde_json::Error> {
    serde_json::to_value(message.clone().checked()?)
}

/// the seal tickets kinds for the additional-kinds registry.
pub static SEAL_TICKETS_KINDS: &[KindEntry<SealTicketsMessage>] = &[
    KindEntry::haruspex(SEAL_TICKETS_KIND, false, 1, decode, encode),
    KindEntry::haruspex(SEAL_TICKETS_REQUEST_KIND, true, 1, decode, encode),
];

struct SealTicketsOffer;
struct SealTicketsRequest;

fn zod_version() -> String {
    format!("z.literal({SEAL_TICKETS_VERSION})")
}

impl ZodSchema for SealTicketsOffer {
    fn zod_schema() -> String {
        let version = zod_version();
        zod_object(&[
            ("type", &zod_literal(SEAL_TICKETS_KIND)),
            ("v", &version),
            (
                "bundles",
                &format!(
                    "z.array(z.record(z.string(), z.unknown())).max({MAX_SEAL_TICKET_BUNDLES})"
                ),
            ),
        ])
    }
}

impl ZodSchema for SealTicketsRequest {
    fn zod_schema() -> String {
        let version = zod_version();
        zod_object(&[
            ("type", &zod_literal(SEAL_TICKETS_REQUEST_KIND)),
            ("v", &version),
            (
                "devices",
                &format!(
                    "z.array(z.string().min(1).max({MAX_SEAL_TICKET_DEVICE_CHARS})).max({MAX_SEAL_TICKET_BUNDLES})"
                ),
            ),
        ])
    }
}

/// adds the seal tickets frames to the protocol's generated schemas.
pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<SealTicketsOffer>("SealTicketsOffer");
    generator.add_schema::<SealTicketsRequest>("SealTicketsRequest");
}

#[cfg(test)]
mod tests;
