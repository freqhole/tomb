//! the signed request intent beside a direct invite redeem or knock. the applicant fixes the
//! request once; the authority verifies it against the authenticated direct request and keeps
//! one outcome per request id in its admission ledger. a request without an intent keeps the
//! older direct behaviour.

use serde_json::Value;

use crate::{
    acl::Role,
    identity::PeerKey,
    record::Ext,
    relay::admission::{
        offer::Offer,
        request::{Carried, Direct, Intent, Op, Text, EXT_KEY, VERSION},
        Delegation, Recipient, Relay, Scope,
    },
    social::{ContactProfile, REQUEST_PROFILE_KEY},
};

use super::super::{Context, PeerError};

/// where an outbound request row keeps the card and signed intent it was created with.
pub(super) const STORED_CARD: &str = "intentCard";
pub(super) const STORED_INTENT: &str = "intent";

/// how long a signed request stays answerable: the longest request lifetime.
const INTENT_LIFETIME_MS: u64 = 30 * 24 * 60 * 60 * 1000;

/// what the authority makes of a direct request's intent.
pub(super) enum Checked {
    /// no intent: the older direct path.
    Absent,
    /// a malformed, mismatched, expired or forged intent: refuse without saying why.
    Refused,
    Verified(Box<Intent>),
}

pub(super) struct Request<'a> {
    pub(super) id: &'a str,
    pub(super) authority: &'a PeerKey,
    pub(super) app: &'a str,
    pub(super) op: Op,
    pub(super) role: Option<Role>,
    pub(super) code: Option<&'a str>,
    pub(super) card: Option<ContactProfile>,
    pub(super) message: &'a str,
}

impl Context {
    /// the signed intent for a direct request, or `None` when this device cannot sign one the
    /// authority would accept (the id, app or code is out of bounds).
    pub(super) fn sign_intent(&self, request: Request<'_>) -> Result<Option<Value>, PeerError> {
        let intent = Intent {
            v: VERSION,
            id: request.id.to_owned(),
            authority: request.authority.clone(),
            app: request.app.to_owned(),
            op: request.op,
            role: request.role,
            code: request.code.map(str::to_owned),
            applicant: self.key().clone(),
            device: self.options.signer.key().clone(),
            deadline_ms: self.now_ms() + INTENT_LIFETIME_MS,
            commitment: Text {
                card: request.card,
                message: request.message.to_owned(),
            }
            .commitment(),
        };
        let scope = Scope {
            endpoint: request.authority.clone(),
            app: request.app.to_owned(),
        };
        if !intent.valid(&scope) {
            return Ok(None);
        }
        let bytes = intent
            .signing_bytes()
            .map_err(|_| PeerError::Invalid("invalid request intent"))?;
        let intent_sig = self.options.signer.sign(&bytes)?;
        Ok(Some(serde_json::to_value(Carried { intent, intent_sig })?))
    }

    /// checks a carried intent against what the direct transport and request establish.
    pub(super) fn check_intent(
        &self,
        ext: Option<&Ext>,
        direct: Direct<'_>,
        text: &Text,
    ) -> Checked {
        let Some(raw) = ext.and_then(|ext| ext.get_raw(EXT_KEY)) else {
            return Checked::Absent;
        };
        let Ok(carried) = serde_json::from_value::<Carried>(raw.clone()) else {
            return Checked::Refused;
        };
        match carried.verify(&direct, text, self.now_ms()) {
            Ok(intent) => Checked::Verified(Box::new(intent.clone())),
            Err(_) => Checked::Refused,
        }
    }

    /// the scope a direct request's intent is checked in: an applicant may have dialled this
    /// device's own key rather than the identity, and names whichever it addressed.
    pub(super) fn addressed_scope(&self, ext: Option<&Ext>, app: &str) -> Scope {
        let device = self.options.signer.key();
        let addressed = ext
            .and_then(|ext| ext.get_raw(EXT_KEY))
            .and_then(|raw| raw.get("intent")?.get("authority"))
            .and_then(|key| serde_json::from_value::<PeerKey>(key.clone()).ok());
        Scope {
            endpoint: if addressed.as_ref() == Some(device) {
                device.clone()
            } else {
                self.key().clone()
            },
            app: app.to_owned(),
        }
    }

    fn now_ms(&self) -> u64 {
        u64::try_from(self.options.clock.now().get()).unwrap_or_default()
    }

    /// the ext bag to resend for an outbound request whose card and signed intent were fixed
    /// when it was created, or `None` when the row has none this device can still send (an older
    /// row, another device's signature, or a passed deadline).
    pub(super) fn stored_request(&self, metadata: Option<&Value>) -> Option<Ext> {
        let metadata = metadata?;
        let carried =
            serde_json::from_value::<Carried>(metadata.get(STORED_INTENT)?.clone()).ok()?;
        if &carried.intent.device != self.options.signer.key()
            || carried.intent.deadline_ms <= self.now_ms()
        {
            return None;
        }
        let mut ext = Ext::new();
        if let Some(card) = metadata.get(STORED_CARD).filter(|card| !card.is_null()) {
            ext.set(REQUEST_PROFILE_KEY, card.clone());
        }
        ext.set(EXT_KEY, metadata.get(STORED_INTENT)?.clone());
        Some(ext)
    }

    /// the sealing evidence this authority hands out for one hosted app, or `None` while it has
    /// no live key delegated to a relay hub, or its device key is not its identity key (only the
    /// identity key can sign the evidence).
    pub(in crate::peer::core) async fn admission_offer(&self, app: &str) -> Option<String> {
        if self.options.signer.key() != self.key() {
            return None;
        }
        let host = self.options.resource_host.as_deref()?;
        let key = host.admission_key(app).await.ok()??;
        let valid_until_ms = u64::try_from(key.valid_until_ms).ok()?;
        if valid_until_ms <= self.now_ms() {
            return None;
        }
        let scope = self.admission_scope(app);
        Offer::issue(
            Recipient {
                scope: scope.clone(),
                suite: key.suite,
                public_key: key.public_key.try_into().ok()?,
                generation: u64::try_from(key.generation).ok()?,
                valid_until_ms,
            },
            Delegation {
                scope,
                relay: Relay {
                    app: key.relay_app?,
                    key: key.relay_key?,
                },
                valid_until_ms,
            },
            |bytes| self.options.signer.sign(bytes).ok(),
        )
        .ok()
    }

    /// starts a new sealing key generation for one hosted app, delegated to one relay hub; the
    /// previous generation's private key is erased. waiting requests sealed to it are resent by
    /// their applicants once they see the new evidence.
    #[cfg(feature = "seal")]
    pub(in crate::peer::core) async fn rotate_admission(
        &self,
        app: &str,
        relay: Relay,
        valid_until_ms: u64,
    ) -> Result<(), PeerError> {
        let host = self
            .options
            .resource_host
            .as_deref()
            .ok_or(PeerError::Invalid("no resource host"))?;
        let generation = host
            .admission_key(app)
            .await?
            .map_or(1, |key| key.generation + 1);
        let (public_key, private_key) = crate::relay::admission::generate_keypair()
            .map_err(|_| PeerError::Invalid("admission key generation failed"))?;
        let now = self.options.clock.now().get();
        host.rotate_admission_key(
            &crate::acl::AdmissionHostKey {
                app: app.to_owned(),
                generation,
                suite: crate::relay::admission::SUITE.to_owned(),
                public_key,
                private_key,
                relay_app: Some(relay.app),
                relay_key: Some(relay.key),
                created_at_ms: now,
                valid_until_ms: i64::try_from(valid_until_ms)
                    .map_err(|_| PeerError::Invalid("invalid admission key lifetime"))?,
            },
            now,
        )
        .await?;
        Ok(())
    }

    /// this authority's admission scope for one hosted app.
    pub(super) fn admission_scope(&self, app: &str) -> Scope {
        Scope {
            endpoint: self.key().clone(),
            app: app.to_owned(),
        }
    }
}

#[cfg(feature = "seal")]
impl super::knocks::PeerAccess<'_> {
    /// see `Context::rotate_admission`.
    #[cfg_attr(not(test), allow(dead_code))] // relay refresh rotates through the context
    pub(crate) async fn rotate_admission(
        &self,
        app: &str,
        relay: Relay,
        valid_until_ms: u64,
    ) -> Result<(), PeerError> {
        self.0.rotate_admission(app, relay, valid_until_ms).await
    }
}

/// where an applicant keeps the one sealed copy of a request it handed to a relay hub.
#[cfg(feature = "seal")]
const ADMISSION_COPY: &str = "peer_core_admission_copy";
/// a pending request's hand-off mark, by knock id: whether its relay hub took the copy. a request
/// whose mark says no is handed off again on the relay refresh tick.
#[cfg(feature = "seal")]
const ADMISSION_HANDED: &str = "peer_core_admission_handed";

#[cfg(feature = "seal")]
impl Context {
    /// hands one pending request to the authority's relay hub and keeps the outcome as its mark.
    pub(in crate::peer::core) async fn hand_off_request(
        &self,
        authority: &PeerKey,
        app: &str,
        row: &crate::knock::KnockRecord,
    ) -> Result<bool, PeerError> {
        let handed = self
            .hand_to_relay_hub(
                authority,
                app,
                &row.id.to_string(),
                row.metadata.as_ref(),
                &row.message,
            )
            .await;
        let record =
            crate::social::RecordId::new(row.id.to_string()).map_err(PeerError::Invalid)?;
        let mut tx = self.options.store.begin().await?;
        super::super::settings::put(
            tx.as_mut(),
            ADMISSION_HANDED,
            &record,
            self.options.clock.now(),
            serde_json::json!({ "handed": matches!(handed, Ok(true)) }),
        )
        .await?;
        tx.commit().await?;
        handed
    }

    /// the relay refresh tick's applicant side: each pending app request whose hand-off did not
    /// reach the relay hub goes again. a request never handed off (it was delivered) has no mark.
    pub(in crate::peer::core) async fn retry_hand_offs(&self) -> Result<(), PeerError> {
        use crate::knock::KnockDirection;
        let Some(store) = self.options.knock_store.as_deref() else {
            return Ok(());
        };
        for row in store
            .list_pending()
            .await?
            .into_iter()
            .filter(|row| row.direction == KnockDirection::Outbound)
        {
            let Some(app) = row
                .metadata
                .as_ref()
                .and_then(|metadata| metadata["app"].as_str())
            else {
                continue;
            };
            let Ok(authority) = PeerKey::parse(&row.node_id) else {
                continue;
            };
            let record =
                crate::social::RecordId::new(row.id.to_string()).map_err(PeerError::Invalid)?;
            let mut tx = self.options.store.begin().await?;
            let mark = tx
                .load_opaque(
                    ADMISSION_HANDED,
                    &record,
                    crate::record::RecordLimits::DEFAULT,
                )
                .await?;
            tx.rollback().await;
            if mark.is_some_and(|mark| mark.deleted_at.is_none() && mark.value["handed"] == false) {
                if let Err(error) = self.hand_off_request(&authority, app, &row).await {
                    self.finding("admission_hand_off_failed", error);
                }
            }
        }
        Ok(())
    }
}

#[cfg(feature = "seal")]
impl Context {
    /// hands one pending request to the authority's relay hub as a sealed copy, when the
    /// authority's evidence (from its friend profile) names one. the copy is sealed once and
    /// kept, so a retry resends the same bytes and the hub answers duplicate; a new generation
    /// of the evidence seals a fresh copy. `Ok(false)`: the hub holds nothing for this request.
    pub(in crate::peer::core) async fn hand_to_relay_hub(
        &self,
        authority: &PeerKey,
        app: &str,
        id: &str,
        metadata: Option<&Value>,
        message: &str,
    ) -> Result<bool, PeerError> {
        use crate::{
            identity::signing::{base64url_decode, base64url_encode},
            protocol::{RelayAckResult, RelayMessage},
            relay::{
                admission::{deadline, VerifiedBinding, KIND, SUITE},
                RelayTarget,
            },
            social::RecordId,
        };
        let snapshot = self.read(self.scope([authority])).await?;
        let (_, hosted) = self.friend_profile_ext(&snapshot).await?;
        let Some(token) = hosted
            .get(authority)
            .and_then(|apps| apps.iter().find(|entry| entry.id == app))
            .and_then(|entry| entry.admission.clone())
        else {
            return Ok(false);
        };
        let now = self.now_ms();
        let scope = Scope {
            endpoint: authority.clone(),
            app: app.to_owned(),
        };
        let Ok(offer) = Offer::decode(&token, &scope, now) else {
            return Ok(false);
        };
        let Ok(selection) = offer.selection() else {
            return Ok(false);
        };
        let Ok(binding) = VerifiedBinding::verify(
            &selection,
            (&offer.recipient, &offer.recipient_sig),
            (&offer.delegation, &offer.delegation_sig),
            now,
        ) else {
            return Ok(false);
        };
        let record = RecordId::new(id).map_err(PeerError::Invalid)?;
        let mut tx = self.options.store.begin().await?;
        let kept = tx
            .load_opaque(
                ADMISSION_COPY,
                &record,
                crate::record::RecordLimits::DEFAULT,
            )
            .await?;
        tx.rollback().await;
        let kept = kept
            .filter(|record| record.deleted_at.is_none())
            .and_then(|record| base64url_decode(record.value["payload"].as_str()?))
            .filter(|sealed| binding.check_held(sealed, now).is_ok());
        let sealed = match kept {
            Some(sealed) => sealed,
            None => {
                let Some(carried) = metadata
                    .and_then(|metadata| metadata.get(STORED_INTENT))
                    .and_then(|value| serde_json::from_value::<Carried>(value.clone()).ok())
                    .filter(|carried| {
                        &carried.intent.device == self.options.signer.key()
                            && carried.intent.deadline_ms > now
                    })
                else {
                    return Ok(false);
                };
                let card = metadata
                    .and_then(|metadata| metadata.get(STORED_CARD))
                    .filter(|card| !card.is_null())
                    .and_then(|card| serde_json::from_value::<ContactProfile>(card.clone()).ok());
                let Some(proof) = self.app_request_proof().await? else {
                    return Ok(false);
                };
                let sealed = {
                    let failed = std::cell::Cell::new(false);
                    let sign = |bytes: &[u8]| {
                        self.options.signer.sign(bytes).unwrap_or_else(|_| {
                            failed.set(true);
                            crate::identity::Signature {
                                suite: String::new(),
                                value: String::new(),
                            }
                        })
                    };
                    let sealed = binding.seal_request(
                        &openmls_rust_crypto::RustCrypto::default(),
                        (
                            &carried.intent,
                            &Text {
                                card,
                                message: message.to_owned(),
                            },
                            &proof,
                        ),
                        &sign,
                        now,
                    );
                    sealed.ok().flatten().filter(|_| !failed.get())
                };
                let Some((sealed, _shortened)) = sealed else {
                    return Ok(false);
                };
                let mut tx = self.options.store.begin().await?;
                super::super::settings::put(
                    tx.as_mut(),
                    ADMISSION_COPY,
                    &record,
                    self.options.clock.now(),
                    serde_json::json!({ "payload": base64url_encode(&sealed), "app": app }),
                )
                .await?;
                tx.commit().await?;
                sealed
            }
        };
        let Some(remaining) = deadline(&sealed).and_then(|deadline| deadline.checked_sub(now))
        else {
            return Ok(false);
        };
        let put = RelayMessage::Put {
            v: 2,
            kind: KIND.to_owned(),
            target: RelayTarget::Peer(authority.clone()).to_string(),
            payload: base64url_encode(&sealed),
            suite: Some(SUITE.to_owned()),
            ttl_ms: Some(remaining),
            slot: None,
            app: Some(app.to_owned()),
            proof: None,
            admission: Some(token),
        };
        Ok(matches!(
            super::super::relay::exchange(self, &offer.delegation.relay.key, &put).await,
            Some(RelayMessage::Ack {
                result: RelayAckResult::Stored | RelayAckResult::Duplicate,
                ..
            })
        ))
    }
}

/// adds the signed intent to a request's ext bag, creating the bag when needed.
pub(super) fn with_intent(ext: Option<Ext>, intent: Option<Value>) -> Option<Ext> {
    let Some(intent) = intent else {
        return ext;
    };
    let mut ext = ext.unwrap_or_default();
    ext.set(EXT_KEY, intent);
    Some(ext)
}
