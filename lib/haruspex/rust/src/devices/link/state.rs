//! what the link state machines step over: the offer, each side's phases, the state, and the events
//! and effects a driver exchanges with them.

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use super::messages::{LinkBundle, LinkFailure, LinkMessage};
use crate::devices::{DeviceOp, DeviceOpStatement, IdentityRef};
use crate::identity::{PeerKey, Signature};
use crate::social::UnixMillis;

/// the one-time offer the new device shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkOffer {
    pub v: u8,
    pub key: PeerKey,
    pub nonce: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: UnixMillis,
    pub dial: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum NewDevicePhase {
    #[serde(rename = "showing_offer")]
    ShowingOffer,
    #[serde(rename = "awaiting_request")]
    AwaitingRequest,
    #[serde(rename = "comparing_code")]
    ComparingCode,
    #[serde(rename = "awaiting_add")]
    AwaitingAdd,
    #[serde(rename = "accepting")]
    Accepting,
    #[serde(rename = "receiving")]
    Receiving,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum ExistingDevicePhase {
    #[serde(rename = "scanning")]
    Scanning,
    #[serde(rename = "dialing")]
    Dialing,
    #[serde(rename = "comparing_code")]
    ComparingCode,
    #[serde(rename = "approving")]
    Approving,
    #[serde(rename = "sending")]
    Sending,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

/// the phases both sides share by meaning.
pub trait LinkPhase: Copy + PartialEq {
    const COMPARING: Self;
    const DONE: Self;
    const FAILED: Self;
}

impl LinkPhase for NewDevicePhase {
    const COMPARING: Self = Self::ComparingCode;
    const DONE: Self = Self::Done;
    const FAILED: Self = Self::Failed;
}

impl LinkPhase for ExistingDevicePhase {
    const COMPARING: Self = Self::ComparingCode;
    const DONE: Self = Self::Done;
    const FAILED: Self = Self::Failed;
}

/// what a side waits for inside a phase that spans a driver round trip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum LinkStage {
    #[serde(rename = "accepted")]
    Accepted,
    #[serde(rename = "verify")]
    Verify,
    #[serde(rename = "result")]
    Result,
    #[serde(rename = "install")]
    Install,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkState<P> {
    pub phase: P,
    pub offer: LinkOffer,
    /// the authenticated counterparty once a stream agreed on the feature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<PeerKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<IdentityRef>,
    #[serde(
        default,
        rename = "existingKey",
        skip_serializing_if = "Option::is_none"
    )]
    pub existing_key: Option<PeerKey>,
    /// each user's answer to "do the words match".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline: Option<UnixMillis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<LinkStage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<LinkFailure>,
}

pub type NewDeviceState = LinkState<NewDevicePhase>;
pub type ExistingDeviceState = LinkState<ExistingDevicePhase>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkEffect {
    Send(LinkMessage),
    ShowCode([&'static str; 4]),
    /// another stream for a taken or used offer: answer link-result with the reason and close it.
    Refuse {
        to: PeerKey,
        reason: LinkFailure,
    },
    /// a stream that did not agree on the feature: close it without any link message.
    TurnAway {
        to: PeerKey,
    },
    /// the existing device's start checks: active itself, the key unknown, the bundle within bounds.
    Check,
    Dial,
    AskGate,
    SendAdd,
    VerifyAcceptance {
        accepted: Signature,
    },
    SendDone,
    Commit,
    SignAcceptance {
        statement: DeviceOpStatement,
    },
    Install {
        ops: Vec<DeviceOp>,
        bundle: LinkBundle,
    },
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LinkEvent {
    Start,
    Hello {
        from: PeerKey,
        agreed: bool,
    },
    Connected {
        agreed: bool,
    },
    Unreachable,
    Message {
        from: PeerKey,
        message: Box<LinkMessage>,
    },
    Confirm {
        ok: bool,
    },
    Gate {
        allowed: bool,
    },
    Signed {
        accepted: Signature,
    },
    Checked {
        ok: bool,
        #[serde(default)]
        reason: Option<LinkFailure>,
    },
    Abort {
        reason: LinkFailure,
    },
    Tick,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkStep<P> {
    pub state: LinkState<P>,
    pub effects: Vec<LinkEffect>,
}

fn start<P>(phase: P, offer: LinkOffer) -> LinkState<P> {
    LinkState {
        phase,
        offer,
        peer: None,
        identity: None,
        existing_key: None,
        local: None,
        remote: None,
        deadline: None,
        stage: None,
        reason: None,
    }
}

pub fn new_device_state(offer: LinkOffer) -> NewDeviceState {
    start(NewDevicePhase::ShowingOffer, offer)
}

pub fn existing_device_state(
    offer: LinkOffer,
    identity: IdentityRef,
    existing_key: PeerKey,
) -> ExistingDeviceState {
    LinkState {
        identity: Some(identity),
        existing_key: Some(existing_key),
        ..start(ExistingDevicePhase::Scanning, offer)
    }
}
