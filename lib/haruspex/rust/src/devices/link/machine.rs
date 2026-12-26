//! the link ceremony as two pure state machines, one per side: a step takes the state, an event and
//! the time, and returns the next state and the effects a driver performs. no io, no clock, no
//! randomness. the transition table fixture runs the same rows here and in ts.

use super::code::link_code;
use super::messages::{LinkFailure, LinkMessage};
use super::state::{
    ExistingDevicePhase, ExistingDeviceState, LinkEffect, LinkEvent, LinkPhase, LinkStage,
    LinkState, LinkStep, NewDevicePhase, NewDeviceState,
};
use crate::identity::PeerKey;
use crate::social::{UnixMillis, MAX_UNIX_MILLIS};

/// once the transfer starts this replaces the offer's expiry as the deadline.
pub const TRANSFER_TIMEOUT_MS: i64 = 30_000;

impl<P: LinkPhase> LinkState<P> {
    fn stay(self, effects: Vec<LinkEffect>) -> LinkStep<P> {
        LinkStep {
            state: self,
            effects,
        }
    }

    fn move_on(mut self, phase: P, effects: Vec<LinkEffect>) -> LinkStep<P> {
        self.phase = phase;
        self.stage = None;
        self.stay(effects)
    }

    /// notify: tell the peer with link-result; false when the failure came from the peer.
    fn fail(
        mut self,
        reason: LinkFailure,
        notify: bool,
        mut effects: Vec<LinkEffect>,
    ) -> LinkStep<P> {
        if self.peer.is_some() {
            if notify {
                effects.push(self.result(false, Some(reason)));
            }
            effects.push(LinkEffect::Close);
        }
        self.reason = Some(reason);
        self.move_on(P::FAILED, effects)
    }

    fn result(&self, ok: bool, reason: Option<LinkFailure>) -> LinkEffect {
        let nonce = self.offer.nonce.clone();
        LinkEffect::Send(LinkMessage::Result {
            v: 1,
            nonce,
            ok,
            reason,
        })
    }

    fn confirm(&self, ok: bool) -> LinkEffect {
        let nonce = self.offer.nonce.clone();
        LinkEffect::Send(LinkMessage::Confirm { v: 1, nonce, ok })
    }

    fn code(&self, existing: &PeerKey) -> LinkEffect {
        LinkEffect::ShowCode(link_code(&self.offer.nonce, existing, &self.offer.key))
    }

    fn transfer_deadline(now: UnixMillis) -> Option<UnixMillis> {
        UnixMillis::new((now.get() + TRANSFER_TIMEOUT_MS).min(MAX_UNIX_MILLIS)).ok()
    }

    /// what both sides do alike; `Err` hands the state back for the side's own table.
    fn shared(
        self,
        event: &LinkEvent,
        now: UnixMillis,
        compared: fn(Self, Vec<LinkEffect>) -> LinkStep<P>,
    ) -> Result<LinkStep<P>, Box<Self>> {
        if self.phase == P::DONE || self.phase == P::FAILED {
            return Ok(self.stay(vec![]));
        }
        if let LinkEvent::Abort { reason } = event {
            return Ok(self.fail(*reason, true, vec![]));
        }
        if now >= self.deadline.unwrap_or(self.offer.expires_at) {
            let reason = match self.deadline {
                None => LinkFailure::Expired,
                Some(_) => LinkFailure::Timeout,
            };
            return Ok(self.fail(reason, true, vec![]));
        }
        let (from, message) = match event {
            LinkEvent::Confirm { ok } if self.phase == P::COMPARING => {
                return Ok(self.answer(true, *ok, compared));
            }
            LinkEvent::Confirm { .. } => return Ok(self.stay(vec![])),
            LinkEvent::Message { from, message } => (from, message),
            _ => return Err(Box::new(self)),
        };
        if self.peer.as_ref() != Some(from) {
            return Ok(self.stay(vec![]));
        }
        if message.nonce() != self.offer.nonce {
            return Ok(self.fail(LinkFailure::BadOffer, true, vec![]));
        }
        match message.as_ref() {
            LinkMessage::Result {
                ok: false, reason, ..
            } => Ok(self.fail(reason.unwrap_or(LinkFailure::Refused), false, vec![])),
            LinkMessage::Confirm { ok, .. } if self.phase == P::COMPARING => {
                Ok(self.answer(false, *ok, compared))
            }
            LinkMessage::Confirm { .. } => Ok(self.fail(LinkFailure::BadOffer, true, vec![])),
            _ => Err(Box::new(self)),
        }
    }

    fn answer(
        mut self,
        local: bool,
        ok: bool,
        compared: fn(Self, Vec<LinkEffect>) -> LinkStep<P>,
    ) -> LinkStep<P> {
        if local && self.local.is_some() {
            return self.stay(vec![]);
        }
        let effects = if local {
            vec![self.confirm(ok)]
        } else {
            vec![]
        };
        if !ok {
            return self.fail(LinkFailure::WrongCode, false, effects);
        }
        if local {
            self.local = Some(true);
        } else {
            self.remote = Some(true);
        }
        if self.local == Some(true) && self.remote == Some(true) {
            compared(self, effects)
        } else {
            self.stay(effects)
        }
    }

    fn unexpected(self, event: &LinkEvent) -> LinkStep<P> {
        match event {
            LinkEvent::Message { .. } => self.fail(LinkFailure::BadOffer, true, vec![]),
            _ => self.stay(vec![]),
        }
    }
}

pub fn step_new_device(
    state: NewDeviceState,
    event: &LinkEvent,
    now: UnixMillis,
) -> LinkStep<NewDevicePhase> {
    use NewDevicePhase as Phase;
    if let LinkEvent::Hello { from, agreed } = event {
        let to = from.clone();
        if !agreed {
            return state.stay(vec![LinkEffect::TurnAway { to }]);
        }
        if state.phase != Phase::ShowingOffer {
            let reason = match state.reason {
                Some(LinkFailure::Expired) => LinkFailure::Expired,
                _ => LinkFailure::Refused,
            };
            return state.stay(vec![LinkEffect::Refuse { to, reason }]);
        }
        if now >= state.offer.expires_at {
            let refuse = LinkEffect::Refuse {
                to,
                reason: LinkFailure::Expired,
            };
            return state.fail(LinkFailure::Expired, false, vec![refuse]);
        }
        let mut state = state;
        state.peer = Some(to);
        return state.move_on(Phase::AwaitingRequest, vec![]);
    }
    let mut state = match state.shared(event, now, |next, effects| {
        next.move_on(Phase::AwaitingAdd, effects)
    }) {
        Ok(step) => return step,
        Err(state) => *state,
    };
    let message = match event {
        LinkEvent::Message { message, .. } => Some(message.as_ref()),
        _ => None,
    };
    match (state.phase, message, event) {
        (
            Phase::AwaitingRequest,
            Some(LinkMessage::Request {
                identity,
                existing_key,
                ..
            }),
            _,
        ) => {
            if state.peer.as_ref() != Some(existing_key) {
                return state.fail(LinkFailure::BadOffer, true, vec![]);
            }
            let code = state.code(existing_key);
            state.identity = Some(identity.clone());
            state.existing_key = Some(existing_key.clone());
            state.move_on(Phase::ComparingCode, vec![code])
        }
        (Phase::AwaitingAdd, Some(LinkMessage::Add { statement, .. }), _) => {
            if statement.key != state.offer.key
                || state.existing_key.as_ref() != Some(&statement.by)
                || state.identity.as_ref() != Some(&statement.identity)
            {
                return state.fail(LinkFailure::BadOffer, true, vec![]);
            }
            let sign = LinkEffect::SignAcceptance {
                statement: statement.clone(),
            };
            state.move_on(Phase::Accepting, vec![sign])
        }
        (Phase::Accepting, _, LinkEvent::Signed { accepted }) => {
            let nonce = state.offer.nonce.clone();
            let accepted = accepted.clone();
            let send = LinkEffect::Send(LinkMessage::Accepted {
                v: 1,
                nonce,
                accepted,
            });
            state.deadline = LinkState::<Phase>::transfer_deadline(now);
            state.move_on(Phase::Receiving, vec![send])
        }
        (Phase::Receiving, Some(LinkMessage::Done { ops, bundle, .. }), _)
            if state.stage.is_none() =>
        {
            state.stage = Some(LinkStage::Install);
            let install = LinkEffect::Install {
                ops: ops.clone(),
                bundle: bundle.clone(),
            };
            state.stay(vec![install])
        }
        (Phase::Receiving, _, LinkEvent::Checked { ok, reason })
            if state.stage == Some(LinkStage::Install) =>
        {
            if *ok {
                let done = state.result(true, None);
                state.move_on(Phase::Done, vec![done, LinkEffect::Close])
            } else {
                state.fail(reason.unwrap_or(LinkFailure::Refused), true, vec![])
            }
        }
        _ => state.unexpected(event),
    }
}

pub fn step_existing_device(
    state: ExistingDeviceState,
    event: &LinkEvent,
    now: UnixMillis,
) -> LinkStep<ExistingDevicePhase> {
    use ExistingDevicePhase as Phase;
    let mut state = match state.shared(event, now, |next, mut effects| {
        effects.push(LinkEffect::AskGate);
        next.move_on(Phase::Approving, effects)
    }) {
        Ok(step) => return step,
        Err(state) => *state,
    };
    let message = match event {
        LinkEvent::Message { message, .. } => Some(message.as_ref()),
        _ => None,
    };
    match (state.phase, message, event) {
        (Phase::Scanning, _, LinkEvent::Start) => state.stay(vec![LinkEffect::Check]),
        (Phase::Scanning, _, LinkEvent::Checked { ok: true, .. }) => {
            state.move_on(Phase::Dialing, vec![LinkEffect::Dial])
        }
        (Phase::Scanning, _, LinkEvent::Checked { reason, .. }) => {
            state.fail(reason.unwrap_or(LinkFailure::Refused), false, vec![])
        }
        (Phase::Dialing, _, LinkEvent::Unreachable) => {
            state.fail(LinkFailure::Unreachable, false, vec![])
        }
        (Phase::Dialing, _, LinkEvent::Connected { agreed }) => {
            state.peer = Some(state.offer.key.clone());
            let (Some(identity), Some(existing_key), true) =
                (state.identity.clone(), state.existing_key.clone(), *agreed)
            else {
                return state.fail(LinkFailure::Unsupported, false, vec![]);
            };
            let nonce = state.offer.nonce.clone();
            let code = state.code(&existing_key);
            let request = LinkMessage::Request {
                v: 1,
                nonce,
                identity,
                existing_key,
            };
            state.move_on(Phase::ComparingCode, vec![LinkEffect::Send(request), code])
        }
        (Phase::Approving, _, LinkEvent::Gate { allowed: true }) => {
            let deadline = LinkState::<Phase>::transfer_deadline(now);
            let mut step = state.move_on(Phase::Sending, vec![LinkEffect::SendAdd]);
            step.state.stage = Some(LinkStage::Accepted);
            step.state.deadline = deadline;
            step
        }
        (Phase::Approving, _, LinkEvent::Gate { allowed: false }) => {
            state.fail(LinkFailure::Unauthorized, true, vec![])
        }
        (Phase::Sending, Some(LinkMessage::Accepted { accepted, .. }), _)
            if state.stage == Some(LinkStage::Accepted) =>
        {
            state.stage = Some(LinkStage::Verify);
            let verify = LinkEffect::VerifyAcceptance {
                accepted: accepted.clone(),
            };
            state.stay(vec![verify])
        }
        (Phase::Sending, _, LinkEvent::Checked { ok, reason })
            if state.stage == Some(LinkStage::Verify) =>
        {
            if *ok {
                state.stage = Some(LinkStage::Result);
                state.stay(vec![LinkEffect::SendDone])
            } else {
                state.fail(reason.unwrap_or(LinkFailure::BadOffer), true, vec![])
            }
        }
        (Phase::Sending, Some(LinkMessage::Result { .. }), _)
            if state.stage == Some(LinkStage::Result) =>
        {
            state.move_on(Phase::Done, vec![LinkEffect::Commit, LinkEffect::Close])
        }
        _ => state.unexpected(event),
    }
}
