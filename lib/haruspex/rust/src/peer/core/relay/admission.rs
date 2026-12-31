//! the authority's side of sealed admission copies: a live sealing key per hosted app,
//! delegated to one relay hub, the dedicated pull of the copies that hub holds, and opening
//! them into the direct knock or redeem path. a held copy never reaches the authority's
//! decision other than through the same checks and ledger a direct request meets.

use std::sync::Arc;

use openmls_rust_crypto::RustCrypto;

use crate::{
    acl::Resource,
    identity::{signing::base64url_decode, PeerKey},
    protocol::{kinds::knock::WireKnockScope, CoreMessage, RelayWireItem},
    record::Ext,
    relay::admission::{
        header, keypair,
        offer::Offer,
        request::{self, Op, Opened},
        selectors, Relay, Scope, VerifiedBinding, SUITE,
    },
    social::REQUEST_PROFILE_KEY,
};

use super::super::{Context, PeerError};
use super::ADMISSION_KEY_LIFETIME_MS;

/// the hosted apps this authority takes requests for: discoverable, listed by the admin writer
/// when there is one, and under a valid policy.
async fn hosted_apps(ctx: &Context) -> Result<Vec<String>, PeerError> {
    use crate::peer::admin::AdminResourceKind;
    let Some(host) = ctx.options.resource_host.as_deref() else {
        return Ok(Vec::new());
    };
    let mut apps = Vec::new();
    for entry in ctx.registered_apps().await {
        if !entry.is_discoverable()
            || ctx
                .options
                .admin_authority
                .as_ref()
                .is_some_and(|authority| {
                    !authority.resources().iter().any(|resource| {
                        resource.kind == AdminResourceKind::App && resource.id == entry.app
                    })
                })
        {
            continue;
        }
        if host
            .policy(&Resource::app(&entry.app))
            .await
            .is_ok_and(|policy| policy.validate().is_ok())
        {
            apps.push(entry.app);
        }
    }
    Ok(apps)
}

fn now_ms(ctx: &Context) -> u64 {
    u64::try_from(ctx.options.clock.now().get()).unwrap_or_default()
}

/// keeps each hosted app's sealing key live and delegated to the first app relay hub in use,
/// rotating when there is none, the hub changed or half its lifetime has passed, then pulls the
/// copies each delegated hub holds. only an identity-key device seals evidence or opens copies.
pub(super) async fn refresh(ctx: &Arc<Context>) -> Result<(), PeerError> {
    if ctx.options.signer.key() != ctx.key() {
        return Ok(());
    }
    let Some(host) = ctx.options.resource_host.as_deref() else {
        return Ok(());
    };
    let apps = hosted_apps(ctx).await?;
    if apps.is_empty() {
        return Ok(());
    }
    let hub = super::app_relays_in_use(ctx)
        .await?
        .into_iter()
        .find(|(_, key)| key != ctx.key());
    let now = now_ms(ctx);
    let mut hubs: Vec<PeerKey> = Vec::new();
    for app in apps {
        let mut key = host.admission_key(&app).await?;
        if let Some((relay_app, relay_key)) = &hub {
            let stale = key.as_ref().is_none_or(|key| {
                key.relay_key.as_ref() != Some(relay_key)
                    || key.relay_app.as_ref() != Some(relay_app)
                    || ctx.options.clock.now().get() - key.created_at_ms
                        >= (key.valid_until_ms - key.created_at_ms) / 2
            });
            if stale {
                let relay = Relay {
                    app: relay_app.clone(),
                    key: relay_key.clone(),
                };
                match ctx
                    .rotate_admission(&app, relay, now + ADMISSION_KEY_LIFETIME_MS)
                    .await
                {
                    Ok(()) => key = host.admission_key(&app).await?,
                    Err(error) => ctx.finding("admission_key_rotation_failed", error),
                }
            }
        }
        if let Some(relay_key) = key.and_then(|key| key.relay_key) {
            if !hubs.contains(&relay_key) {
                hubs.push(relay_key);
            }
        }
    }
    for hub in hubs {
        super::pull(ctx, &hub, true).await?;
    }
    Ok(())
}

impl Context {
    /// takes in one sealed copy pulled from `hub`. `true`: done with it (admitted, refused,
    /// unreadable or sealed to a retired key); `false`: keep it held and try again later.
    pub(super) async fn receive_held_admission(&self, hub: &PeerKey, item: &RelayWireItem) -> bool {
        let result = async {
            let Some(opened) = self.open_held(hub, item).await? else {
                return Ok(true);
            };
            match opened.intent.op {
                Op::Knock => self.knock_held(&opened).await,
                Op::Redeem => self.redeem_held(&opened).await,
            }
            .map(|_| true)
        }
        .await;
        result.unwrap_or_else(|error: PeerError| {
            self.finding("admission_copy_failed", error);
            false
        })
    }

    /// opens a held copy under the current key generation of the app whose evidence it names.
    /// `None`: not a copy this authority can open; it is dropped with a finding.
    pub(super) async fn open_held(
        &self,
        hub: &PeerKey,
        item: &RelayWireItem,
    ) -> Result<Option<Opened>, PeerError> {
        let Some(host) = self.options.resource_host.as_deref() else {
            return Ok(None);
        };
        let sealed = base64url_decode(&item.payload).filter(|_| {
            item.suite.as_deref() == Some(SUITE) && self.options.signer.key() == self.key()
        });
        let Some((sealed, (recipient, delegation))) = sealed.and_then(|sealed| {
            let selected = selectors(&sealed)?;
            Some((sealed, selected))
        }) else {
            self.finding(
                "admission_copy_dropped",
                "a malformed admission copy was dropped",
            );
            return Ok(None);
        };
        let now = now_ms(self);
        for app in hosted_apps(self).await? {
            let Some(key) = host.admission_key(&app).await? else {
                continue;
            };
            if key.relay_key.as_ref() != Some(hub) {
                continue;
            }
            let Some(token) = self.admission_offer(&app).await else {
                continue;
            };
            let scope = Scope {
                endpoint: self.key().clone(),
                app,
            };
            let Ok(offer) = Offer::decode(&token, &scope, now) else {
                continue;
            };
            let Ok(selection) = offer.selection() else {
                continue;
            };
            if selection.recipient != recipient || selection.delegation != delegation {
                continue;
            }
            let opened = VerifiedBinding::verify(
                &selection,
                (&offer.recipient, &offer.recipient_sig),
                (&offer.delegation, &offer.delegation_sig),
                now,
            )
            .and_then(|binding| {
                binding.open(
                    &RustCrypto::default(),
                    &keypair(key.public_key.clone(), key.private_key.clone()),
                    &sealed,
                    now,
                )
            })
            .and_then(|plaintext| {
                request::decode(&plaintext, header(&sealed).unwrap_or_default(), &scope)
            });
            return Ok(match opened {
                Ok(opened) => Some(opened),
                Err(_) => {
                    self.finding("admission_copy_dropped", "an admission copy did not open");
                    None
                }
            });
        }
        self.finding(
            "admission_copy_dropped",
            "an admission copy sealed to a retired key was dropped",
        );
        Ok(None)
    }

    /// a held knock enters the direct knock path, with the signing device in place of the
    /// transport device and no reply stream.
    pub(super) async fn knock_held(&self, opened: &Opened) -> Result<bool, PeerError> {
        let intent = &opened.intent;
        let ext = match &opened.text.card {
            Some(card) => {
                let mut ext = Ext::new();
                ext.set_typed(REQUEST_PROFILE_KEY, card)?;
                Some(ext)
            }
            None => None,
        };
        let message = CoreMessage::KnockRequest {
            v: 1,
            knock_id: intent.id.clone(),
            node_id: intent
                .applicant
                .canonical_text()
                .map_err(|_| PeerError::Invalid("invalid applicant key"))?,
            username: None,
            message: opened.text.message.clone(),
            scope: WireKnockScope::Resource {
                resource_id: intent.app.clone(),
                requested_role: intent.role,
            },
            app: Some(intent.app.clone()),
            authority: (!opened.proof.is_empty()).then(|| opened.proof.clone()),
            ext,
        };
        let admitted = self
            .receive_knock(
                &intent.device,
                false,
                &intent.device,
                message,
                None,
                Some(opened),
            )
            .await?;
        if admitted {
            self.changed();
        }
        Ok(admitted)
    }
}
